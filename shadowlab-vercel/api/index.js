export const config = {
  runtime: "edge",
  regions: ["iad1"]
};

export default async function handler(request) {
  const url = new URL(request.url);
  const env = process.env;

  if (request.method === "OPTIONS") {
    return new Response(null, {
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
      },
    });
  }

  // API 1：本地/YT 音軌轉錄（從美國機房直接呼叫 Gemini 轉錄，無香港 IP 封鎖）
  if (url.pathname === "/api/transcribe" && request.method === "POST") {
    try {
      const { base64Data, lang } = await request.json();
      if (!env.Secret) {
        return jsonResponse({ error: "未設定環境變數 Secret (Gemini API Key)。" }, 400);
      }
      const geminiSegments = await transcribeAudioChunkWithGemini(env.Secret.trim(), base64Data, lang);
      return jsonResponse(geminiSegments);
    } catch (err) {
      return jsonResponse({ error: err.message }, 500);
    }
  }

  // API 2：批量講者辨識與翻譯
  if (url.pathname === "/api/translate" && request.method === "POST") {
    try {
      if (!env.Secret) return jsonResponse({ error: "未設定 Secret" }, 400);
      const { segments, lang } = await request.json();
      if (!Array.isArray(segments) || segments.length === 0) return jsonResponse([]);
      const processed = await diarizeAndTranslateSegments(env.Secret.trim(), segments, lang);
      return jsonResponse(processed);
    } catch (err) {
      return jsonResponse({ error: err.message }, 500);
    }
  }

  // API 3：YouTube 多層備援抓取（1. CC 軟字幕 -> 2. RAPIDAPI_KEY -> 3. Secret Gemini 多模態）
  if (url.pathname === "/api/yt-proxy" && request.method === "POST") {
    try {
      const { videoId, lang, forceAudio, forceGemini } = await request.json();
      const targetPrefix = lang === "Japanese" ? "ja" : lang === "Cantonese" ? "zh" : "en";
      const youtubeWatchUrl = `https://www.youtube.com/watch?v=${videoId}`;

      if (!forceAudio && !forceGemini) {
        let tracks = null;
        try {
          const innertubeRes = await fetch("https://www.youtube.com/youtubei/v1/player?prettyPrint=false", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "User-Agent": "com.google.android.youtube/19.29.37 (Linux; U; Android 14; en_US) gzip",
              "X-YouTube-Client-Name": "3",
              "X-YouTube-Client-Version": "19.29.37",
            },
            body: JSON.stringify({
              context: {
                client: {
                  clientName: "ANDROID",
                  clientVersion: "19.29.37",
                  androidSdkVersion: 34,
                  hl: targetPrefix === "zh" ? "zh-HK" : targetPrefix,
                  gl: "US",
                },
              },
              videoId: videoId,
            }),
          });
          if (innertubeRes.ok) {
            const playerJson = await innertubeRes.json();
            tracks = playerJson?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
          }
        } catch (e) {}

        if (Array.isArray(tracks) && tracks.length > 0) {
          const selected =
            tracks.find((t) => t.languageCode.startsWith(targetPrefix) && t.kind !== "asr") ||
            tracks.find((t) => t.languageCode.startsWith(targetPrefix)) ||
            (targetPrefix === "zh" ? tracks.find((t) => t.languageCode.includes("zh")) : null) ||
            tracks[0];

          const cleanBaseUrl = selected.baseUrl.replace(/&fmt=[^&]+/g, "") + "&fmt=json3";
          const subRes = await fetch(cleanBaseUrl);
          if (subRes.ok) {
            const subJson = await subRes.json();
            const parsed = parseYouTubeJson3(subJson, lang === "Japanese" || lang === "Cantonese");
            if (parsed.length > 0) return jsonResponse({ mode: "captions", segments: parsed });
          }
        }
      }

      let rapidErrorMsg = "";
      if (env.RAPIDAPI_KEY && !forceGemini) {
        try {
          const rapidHost = env.RAPIDAPI_HOST || "youtube-mp36.p.rapidapi.com";
          const rapidUrl = `https://${rapidHost}/dl?id=${encodeURIComponent(videoId)}`;
          for (let attempt = 0; attempt < 5; attempt++) {
            const rapidRes = await fetch(rapidUrl, {
              method: "GET",
              headers: {
                "x-rapidapi-key": env.RAPIDAPI_KEY,
                "x-rapidapi-host": rapidHost,
              },
            });
            if (!rapidRes.ok) {
              rapidErrorMsg = `RapidAPI 錯誤 (${rapidRes.status})`;
              break;
            }
            const rapidData = await rapidRes.json();
            const audioDownloadUrl = rapidData.link || rapidData.url || rapidData.audio_url || rapidData?.links?.[0]?.url;
            if (audioDownloadUrl) {
              return jsonResponse({ mode: "audio_url", audioUrl: audioDownloadUrl, title: rapidData.title || videoId });
            }
            if (rapidData.status === "processing" || rapidData.msg === "in process") {
              rapidErrorMsg = "音訊轉碼逾時";
              await new Promise((r) => setTimeout(r, 3000));
              continue;
            }
            rapidErrorMsg = rapidData.msg || "RapidAPI 未回傳音訊連結";
            break;
          }
        } catch (rErr) {
          rapidErrorMsg = rErr.message;
        }
      }

      if (env.Secret) {
        try {
          const geminiSegments = await transcribeYouTubeWithGemini(env.Secret.trim(), youtubeWatchUrl, lang);
          if (Array.isArray(geminiSegments) && geminiSegments.length > 0) {
            return jsonResponse({ mode: "captions", segments: geminiSegments, provider: "Gemini Fallback" });
          }
        } catch (gErr) {
          return jsonResponse({
            error: "ALL_FALLBACKS_FAILED",
            message: `RapidAPI (${rapidErrorMsg || "已略過"}) 與 Secret (Gemini 備援: ${gErr.message}) 均未能取得字幕。`
          }, 502);
        }
      }

      return jsonResponse({ error: "NO_AVAILABLE_PROVIDER", message: "請設定 RAPIDAPI_KEY 或 Secret。" }, 404);
    } catch (err) {
      return jsonResponse({ error: err.message }, 500);
    }
  }

  // API 4：音訊串流 CORS 代理
  if (url.pathname === "/api/audio-stream" && request.method === "GET") {
    try {
      const targetUrl = url.searchParams.get("url");
      if (!targetUrl) return new Response("Missing url", { status: 400 });
      const upstream = await fetch(targetUrl, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
          "Referer": "https://ytmp3.cc/",
          "Accept": "*/*",
        },
      });
      if (!upstream.ok) return new Response(`Upstream audio error: ${upstream.status}`, { status: 502 });
      return new Response(upstream.body, {
        headers: {
          "Content-Type": upstream.headers.get("Content-Type") || "audio/mpeg",
          "Access-Control-Allow-Origin": "*",
          "Cache-Control": "no-store",
        },
      });
    } catch (err) {
      return new Response(err.message, { status: 500 });
    }
  }

  return jsonResponse({ error: "Not Found" }, 404);
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

let cachedGeminiModels = null;

function buildGeminiRequestAuth(rawKey, baseUrl) {
  const key = (rawKey || "").trim();
  const headers = { "Content-Type": "application/json" };
  if (key.startsWith("AQ.")) {
    headers["x-goog-api-key"] = key;
    return { url: baseUrl, headers };
  }
  const sep = baseUrl.includes("?") ? "&" : "?";
  return { url: `${baseUrl}${sep}key=${encodeURIComponent(key)}`, headers };
}

async function getAvailableGeminiModels(geminiKey, preferAudio = false) {
  if (!preferAudio && cachedGeminiModels && cachedGeminiModels.length > 0) return cachedGeminiModels;
  const fallbackAudio = [
    "v1beta/models/gemini-3.5-transcribe",
    "v1beta/models/gemini-3.8-flash",
    "v1beta/models/gemini-3.5-flash-lite",
    "v1beta/models/gemini-4-neon",
    "v1beta/models/gemini-3-flash-preview"
  ];
  const fallbackGeneral = [
    "v1beta/models/gemini-3.8-flash",
    "v1beta/models/gemini-3.5-flash-lite",
    "v1beta/models/gemini-4-neon",
    "v1beta/models/gemini-3-flash-preview"
  ];
  try {
    const auth = buildGeminiRequestAuth(geminiKey, "https://generativelanguage.googleapis.com/v1beta/models");
    const res = await fetch(auth.url, { headers: auth.headers });
    if (res.ok) {
      const data = await res.json();
      const models = (data.models || [])
        .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes("generateContent"))
        .map((m) => `v1beta/models/${m.name.replace(/^models\//, "")}`)
        .filter((name) => name.includes("gemini") && !name.includes("1.5") && !name.includes("2.0") && !name.includes("2.5") && !name.includes("embedding") && !name.includes("aqa") && !name.includes("imagen") && !name.includes("tts"));
      models.sort((a, b) => {
        const score = (n) => (preferAudio && n.includes("transcribe") ? 200 : 0) + (n.includes("3.8-flash") ? 150 : n.includes("3.5-flash-lite") ? 140 : n.includes("4-neon") ? 130 : n.includes("flash") ? 50 : 0);
        return score(b) - score(a);
      });
      if (models.length > 0) {
        if (!preferAudio) cachedGeminiModels = models.slice(0, 5);
        return models.slice(0, 5);
      }
    }
  } catch (e) {}
  return preferAudio ? fallbackAudio : fallbackGeneral;
}

async function transcribeYouTubeWithGemini(geminiKey, youtubeUrl, lang) {
  const isYue = lang === "Cantonese";
  const isJa = lang === "Japanese";
  const isCJK = isYue || isJa;
  const instruction = isYue
    ? `請仔細聆聽這段 YouTube 影片的廣東話語音，生成精準的時間軸逐字稿字幕：
1. 根據對話輪替與語氣辨識不同講者，標記為「講者 A」、「講者 B」等。
2. 原文請使用道地香港廣東話口語字（係、唔、嘅、咗、啲、冇、喺、佢哋），每句約 10-25 字。
3. 同時提供對應的繁體中文書面語翻譯。
4. 嚴格只輸出 JSON 陣列：[{"start": 0.0, "end": 3.5, "speaker": "講者 A", "en": "廣東話原文", "zh": "繁中翻譯"}]`
    : `Listen carefully to this YouTube video in ${isJa ? "Japanese" : "English"} and generate accurate timestamped subtitles with speaker labels ("講者 A", "講者 B") and Traditional Chinese translation. Output STRICTLY a JSON array: [{"start": 0.0, "end": 3.5, "speaker": "講者 A", "en": "Original text", "zh": "繁體中文翻譯"}]`;

  const candidatePaths = await getAvailableGeminiModels(geminiKey, false);
  let data = null;
  let lastError = "";
  for (const modelPath of candidatePaths) {
    const auth = buildGeminiRequestAuth(geminiKey, `https://generativelanguage.googleapis.com/${modelPath}:generateContent`);
    const res = await fetch(auth.url, {
      method: "POST",
      headers: auth.headers,
      body: JSON.stringify({
        contents: [{ parts: [{ fileData: { fileUri: youtubeUrl } }, { text: instruction }] }],
        generationConfig: { temperature: 0.2, responseMimeType: "application/json" }
      })
    });
    if (res.ok) {
      data = await res.json();
      break;
    } else {
      const errText = await res.text();
      lastError = `${modelPath} (${res.status}): ${errText.slice(0, 140)}`;
    }
  }
  if (!data) throw new Error(`Gemini API 回應錯誤 - ${lastError}`);
  const rawOutput = data?.candidates?.[0]?.content?.parts?.[0]?.text || "[]";
  const list = JSON.parse(rawOutput.replace(/^```json\s*/i, "").replace(/```\s*$/i, "").trim());
  if (!Array.isArray(list)) return [];
  return list.filter((item) => item && typeof item.en === "string" && item.en.trim()).map((item, idx, arr) => {
    const start = Number(Number(item.start || 0).toFixed(2));
    const fallbackEnd = idx < arr.length - 1 ? Number(arr[idx + 1].start || start + 3) : start + 4;
    const end = Number(Math.max(start + 0.5, Number(item.end || fallbackEnd)).toFixed(2));
    const text = item.en.trim();
    return {
      start, end,
      speaker: (item.speaker || "講者 A").trim(),
      en: text,
      zh: (item.zh || "").trim(),
      words: isCJK ? buildCJKWordTimings(text, start, end) : buildEnglishWordTimings(text, start, end),
    };
  });
}

async function transcribeAudioChunkWithGemini(geminiKey, base64Wav, lang) {
  const isYue = lang === "Cantonese";
  const isJa = lang === "Japanese";
  const isCJK = isYue || isJa;
  const instruction = isYue
    ? `請仔細聆聽這段約 30 秒的香港廣東話音訊，生成精準的時間軸字幕（時間相對於此音訊開頭 0.0 秒起算）：
1. 辨識不同講者，標記為「講者 A」、「講者 B」等。
2. 原文使用道地香港廣東話口語字（係、唔、嘅、咗、啲、冇、喺、佢哋），每句約 10-25 字。
3. 提供對應的繁體中文書面語翻譯。
4. 若無人說話請輸出 []。嚴格只輸出 JSON 陣列：[{"start": 0.0, "end": 3.5, "speaker": "講者 A", "en": "廣東話原文", "zh": "繁中翻譯"}]`
    : `Transcribe this ~30s ${isJa ? "Japanese" : "English"} audio clip with relative timestamps (starting at 0.0s), speaker labels ("講者 A", "講者 B"), and Traditional Chinese translation. Output STRICTLY a JSON array: [{"start": 0.0, "end": 3.5, "speaker": "講者 A", "en": "Original text", "zh": "繁體中文翻譯"}]`;

  const candidatePaths = await getAvailableGeminiModels(geminiKey, true);
  let data = null;
  let lastDetail = "";
  for (const modelPath of candidatePaths) {
    const auth = buildGeminiRequestAuth(geminiKey, `https://generativelanguage.googleapis.com/${modelPath}:generateContent`);
    const res = await fetch(auth.url, {
      method: "POST",
      headers: auth.headers,
      body: JSON.stringify({
        contents: [{ parts: [{ inlineData: { mimeType: "audio/wav", data: base64Wav } }, { text: instruction }] }],
        generationConfig: { temperature: 0.2, responseMimeType: "application/json" }
      })
    });
    if (res.ok) {
      data = await res.json();
      break;
    } else {
      const errBody = await res.text();
      lastDetail = `${modelPath} (${res.status}): ${errBody.slice(0, 140)}`;
    }
  }
  if (!data) throw new Error(`Gemini 音訊轉錄失敗 - ${lastDetail}`);
  const rawOutput = data?.candidates?.[0]?.content?.parts?.[0]?.text || "[]";
  const list = JSON.parse(rawOutput.replace(/^```json\s*/i, "").replace(/```\s*$/i, "").trim());
  if (!Array.isArray(list)) return [];
  return list.filter((item) => item && typeof item.en === "string" && item.en.trim()).map((item) => {
    const start = Number(Number(item.start || 0).toFixed(2));
    const end = Number(Math.max(start + 0.5, Number(item.end || start + 3)).toFixed(2));
    const text = item.en.trim();
    return {
      start, end,
      speaker: (item.speaker || "講者 A").trim(),
      en: text,
      zh: (item.zh || "").trim(),
      words: isCJK ? buildCJKWordTimings(text, start, end) : buildEnglishWordTimings(text, start, end),
    };
  });
}

async function diarizeAndTranslateSegments(geminiKey, segments, lang) {
  const isYue = lang === "Cantonese";
  const numberedLines = segments.map((s, idx) => `[${idx}] (${s.start}s-${s.end}s) ${s.en}`).join("\n");
  const prompt = isYue
    ? `Identify speakers ("講者 A", "講者 B"), polish Cantonese characters, and translate to Traditional Chinese. Output STRICTLY one line per item: [index] | Speaker | Polished Cantonese | Standard Traditional Chinese\nLines:\n${numberedLines}`
    : `Identify speakers ("講者 A", "講者 B") and translate ${lang} lines to Traditional Chinese. Output STRICTLY one line per item: [index] | Speaker | Original Text | Traditional Chinese Translation\nLines:\n${numberedLines}`;

  const candidatePaths = await getAvailableGeminiModels(geminiKey, false);
  let rawText = "";
  for (const modelPath of candidatePaths) {
    try {
      const auth = buildGeminiRequestAuth(geminiKey, `https://generativelanguage.googleapis.com/${modelPath}:generateContent`);
      const gRes = await fetch(auth.url, {
        method: "POST",
        headers: auth.headers,
        body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }),
      });
      if (gRes.ok) {
        const gData = await gRes.json();
        rawText = gData?.candidates?.[0]?.content?.parts?.[0]?.text || "";
        if (rawText) break;
      }
    } catch (e) {}
  }

  const parsedMap = {};
  rawText.split("\n").forEach((line) => {
    const m = line.match(/^\[(\d+)\]\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*(.+)$/);
    if (m) parsedMap[Number(m[1])] = { speaker: m[2].trim(), polishedPrimary: m[3].trim(), zh: m[4].trim() };
  });

  return segments.map((seg, idx) => {
    const info = parsedMap[idx];
    if (!info) return seg;
    const updatedEn = isYue && info.polishedPrimary ? info.polishedPrimary : seg.en;
    return { ...seg, speaker: info.speaker || "講者 A", en: updatedEn, zh: info.zh || "", words: isYue ? buildCJKWordTimings(updatedEn, seg.start, seg.end) : seg.words };
  });
}

function buildCJKTokensRaw(text) {
  return text.match(/[\u4e00-\u9fa5]+[\u3040-\u309f]*|[\u30a0-\u30ffー]+|[\u3040-\u309f]+|[a-zA-Z0-9]+|[^\s]/g) || [text];
}

function buildCJKWordTimings(text, start, end) {
  const tokens = buildCJKTokensRaw(text);
  const totalDur = Math.max(0.3, end - start);
  const totalChars = tokens.reduce((acc, t) => acc + t.length, 0) || 1;
  let cursor = start;
  return tokens.map((tk) => {
    const dur = (tk.length / totalChars) * totalDur;
    const wStart = Number(cursor.toFixed(2));
    cursor += dur;
    return { word: tk, start: wStart, end: Number(cursor.toFixed(2)) };
  });
}

function buildEnglishWordTimings(text, start, end) {
  const tokens = text.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [];
  const totalDur = Math.max(0.4, end - start);
  const totalChars = tokens.reduce((acc, t) => acc + t.length, 0) || 1;
  let cursor = start;
  return tokens.map((token) => {
    const dur = (token.length / totalChars) * totalDur;
    const wStart = Number(cursor.toFixed(2));
    cursor += dur;
    return { word: token, start: wStart, end: Number(cursor.toFixed(2)) };
  });
}

function parseYouTubeJson3(subJson, isCJK) {
  const events = subJson?.events || [];
  const segments = [];
  for (const ev of events) {
    if (!Array.isArray(ev.segs) || typeof ev.tStartMs !== "number") continue;
    const start = Number((ev.tStartMs / 1000).toFixed(2));
    const end = Number((start + (ev.dDurationMs || 3000) / 1000).toFixed(2));
    const fullText = ev.segs.map((s) => s.utf8 || "").join("").replace(/\s+/g, " ").trim();
    if (fullText) {
      segments.push({ start, end, speaker: "講者 A", en: fullText, zh: "", words: isCJK ? buildCJKWordTimings(fullText, start, end) : buildEnglishWordTimings(fullText, start, end) });
    }
  }
  return segments;
}