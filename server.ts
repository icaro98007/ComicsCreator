/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */
import express from "express";
import path from "path";
import fs from "fs";
import zlib from "zlib";
import { createServer as createViteServer } from "vite";

const envPath = path.join(process.cwd(), ".env");
if (fs.existsSync(envPath) && typeof process.loadEnvFile === "function") {
  process.loadEnvFile(envPath);
}

class BoundedMap<K, V> extends Map<K, V> {
  maxEntries: number;
  constructor(maxEntries: number) {
    super();
    this.maxEntries = maxEntries;
  }
  set(key: K, value: V): this {
    if (this.has(key)) {
      this.delete(key);
    } else if (this.size >= this.maxEntries) {
      const oldest = this.keys().next().value;
      if (oldest !== undefined) this.delete(oldest);
    }
    return super.set(key, value);
  }
}

function stripHttpOptions(val: any): any {
  if (!val || typeof val !== "object") return val;
  if (Array.isArray(val)) return val.map(stripHttpOptions);
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(val)) {
    if (
      k === "httpOptions" ||
      k === "http_options" ||
      k === "__proto__" ||
      k === "constructor" ||
      k === "prototype" ||
      k === "cachedContent" ||
      k === "cached_content" ||
      k === "fileSearch" ||
      k === "file_search" ||
      k === "corpora" ||
      k === "semanticRetriever" ||
      k === "semantic_retriever"
    ) {
      continue;
    }
    if ((k === "fileData" || k === "file_data") && v && typeof v === "object") {
      const rawU = (v as any).fileUri ?? (v as any).file_uri;
      const u = typeof rawU === "string" ? rawU.trim() : "";
      if (!/^https:\/\/(?:www\.|m\.)?(?:youtube\.com|youtu\.be)\//i.test(u)) continue;
    }
    out[k] = stripHttpOptions(v);
  }
  return out;
}

function serializeGenerateContentResponse(r: any) {
  return {
    candidates: r?.candidates,
    promptFeedback: r?.promptFeedback,
    usageMetadata: r?.usageMetadata,
    modelVersion: r?.modelVersion,
    responseId: r?.responseId,
    text: r?.text,
    functionCalls: r?.functionCalls,
    data: r?.data,
    executableCode: r?.executableCode,
    codeExecutionResult: r?.codeExecutionResult,
  };
}

function buildStoryboardPanelBase64(promptText: string): string {
  const cleanText = (promptText || "Escena en progreso...")
    .replace(/[<>&"']/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  const words = cleanText.split(" ");
  const lines: string[] = [];
  let current = "";
  for (const w of words) {
    if ((current + " " + w).trim().length <= 46) {
      current = (current + " " + w).trim();
    } else {
      if (current) lines.push(current);
      current = w;
    }
    if (lines.length >= 6) break;
  }
  if (current && lines.length < 6) lines.push(current);

  const tspans = lines
    .map(
      (line, idx) =>
        `<tspan x="40" dy="${idx === 0 ? 0 : 26}">${line}</tspan>`
    )
    .join("");

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="1000" viewBox="0 0 800 1000">
    <defs>
      <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="#141824"/>
        <stop offset="100%" stop-color="#090b10"/>
      </linearGradient>
    </defs>
    <rect width="800" height="1000" fill="url(#bg)"/>
    <rect x="24" y="24" width="752" height="952" fill="none" stroke="#facc15" stroke-width="4"/>
    <rect x="40" y="44" width="230" height="34" fill="#facc15"/>
    <text x="52" y="67" font-family="monospace" font-weight="bold" font-size="16" fill="#090b10">STORYBOARD LOCAL</text>
    <text x="40" y="140" font-family="sans-serif" font-size="20" fill="#e2e8f0">${tspans}</text>
    <text x="40" y="945" font-family="monospace" font-size="14" fill="#94a3b8">Motor: Ollama (${process.env.OLLAMA_MODEL || "qwen2.5:14b"}) | Local</text>
  </svg>`;

  return Buffer.from(svg, "utf-8").toString("base64");
}

function extractRawPdfFallbackText(pdfBuffer: Buffer): string {
  try {
    const rawStr = pdfBuffer.toString("latin1");
    const chunks: string[] = [];

    const streamRegex = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
    let match: RegExpExecArray | null;
    while ((match = streamRegex.exec(rawStr)) !== null) {
      const streamData = Buffer.from(match[1], "latin1");
      let decoded = "";
      try {
        decoded = zlib.inflateSync(streamData).toString("latin1");
      } catch {
        decoded = match[1];
      }

      const textMatches = decoded.match(/\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*Tj/g) || [];
      for (const tm of textMatches) {
        const inner = tm
          .replace(/\)\s*Tj$/, "")
          .replace(/^\(/, "")
          .replace(/\\([()\\])/g, "$1")
          .replace(/\\[nrt]/g, " ");
        if (/[a-zA-Z0-9áéíóúÁÉÍÓÚñÑ]/.test(inner)) {
          chunks.push(inner);
        }
      }

      const arrayTextMatches = decoded.match(/\[([\s\S]*?)\]\s*TJ/g) || [];
      for (const atm of arrayTextMatches) {
        const parts = atm.match(/\(([^()\\]*(?:\\.[^()\\]*)*)\)/g) || [];
        const joined = parts
          .map((p) =>
            p
              .slice(1, -1)
              .replace(/\\([()\\])/g, "$1")
              .replace(/\\[nrt]/g, " ")
          )
          .join("");
        if (/[a-zA-Z0-9áéíóúÁÉÍÓÚñÑ]/.test(joined)) {
          chunks.push(joined);
        }
      }
    }

    return chunks.join(" ").replace(/\s+/g, " ").trim();
  } catch {
    return "";
  }
}

function extractPromptText(input: any): string {
  if (typeof input === "string") return input;
  if (Array.isArray(input)) {
    return input
      .map((item) => {
        if (typeof item === "string") return item;
        if (item?.text) return item.text;
        if (Array.isArray(item?.parts)) {
          return item.parts.map((p: any) => p?.text || "").join("\n");
        }
        return "";
      })
      .join("\n");
  }
  if (input?.parts && Array.isArray(input.parts)) {
    return input.parts.map((p: any) => p?.text || "").join("\n");
  }
  return JSON.stringify(input || "");
}

let lastGuideDescription = "";
let activeHeroDescription = "";

function extractInlineImages(input: any): string[] {
  const images: string[] = [];
  const walk = (node: any) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    const inline = node.inlineData || node.inline_data;
    if (inline?.data && typeof inline.data === "string") {
      images.push(inline.data);
    }
    for (const val of Object.values(node)) {
      walk(val);
    }
  };
  walk(input);
  return images;
}

async function analyzeGuideImageIfPresent(
  contents: any,
  ollamaUrl: string
): Promise<string> {
  const images = extractInlineImages(contents);
  if (images.length === 0) {
    return activeHeroDescription || lastGuideDescription;
  }

  const visionModel = process.env.OLLAMA_VISION_MODEL || "moondream";
  try {
    const res = await fetch(`${ollamaUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: visionModel,
        stream: false,
        messages: [
          {
            role: "user",
            content:
              "Describe briefly in English (max 35 words, comma-separated tags) the main subject of this reference image for an illustrator: accurately state age group (young woman, young man, child, or elderly person), hair color and style, clothing, and key visual traits. Do not call a young person elderly.",
            images: [images[0]],
          },
        ],
      }),
    });
    if (res.ok) {
      const data: any = await res.json();
      const desc = (data?.message?.content || "").replace(/\s+/g, " ").trim();
      if (desc) {
        lastGuideDescription = desc.slice(0, 260);
        activeHeroDescription = lastGuideDescription;
        console.log("[Vision Guide]:", lastGuideDescription);
      }
    }
  } catch (err: any) {
    console.warn("[Vision Guide Warning]:", err?.message || err);
  }
  return activeHeroDescription || lastGuideDescription;
}

function ensureComicDialogues(rawText: string): string {
  try {
    const cleaned = rawText.replace(/```json/gi, "").replace(/```/g, "").trim();
    const parsed = JSON.parse(cleaned);
    const enrichPanel = (panel: any, idx: number) => {
      if (!panel || typeof panel !== "object") return panel;
      const fallbackLine =
        panel.dialogue ||
        panel.speech ||
        panel.line ||
        panel.caption ||
        panel.narration ||
        `"No podemos detenernos ahora; hay que seguir adelante."`;
      if (!panel.dialogue || String(panel.dialogue).trim() === "") {
        panel.dialogue = fallbackLine;
      }
      if (!panel.caption || String(panel.caption).trim() === "") {
        panel.caption = `Escena ${idx + 1}: la tensión aumenta en el momento clave.`;
      }
      if (Array.isArray(panel.panels)) {
        panel.panels = panel.panels.map((p: any, pIdx: number) => enrichPanel(p, pIdx));
      }
      return panel;
    };

    if (Array.isArray(parsed.pages)) {
      parsed.pages = parsed.pages.map((pg: any, i: number) => enrichPanel(pg, i));
    } else if (Array.isArray(parsed.panels)) {
      parsed.panels = parsed.panels.map((pn: any, i: number) => enrichPanel(pn, i));
    }
    return JSON.stringify(parsed);
  } catch {
    return rawText;
  }
}

function extractGuideTraits(promptText: string): string {
  const traits: string[] = [];

  const charMatch = promptText.match(/Character:\s*([^\n.]+)/i);
  if (charMatch?.[1]) {
    traits.push(charMatch[1].trim());
  }

  const sceneMatch = promptText.match(/SCENE:\s*([^\n]+)/i);
  if (sceneMatch?.[1]) {
    traits.push(sceneMatch[1].trim());
  }

  const visualKeywords = [
    ["anciana", "elderly woman, old lady"],
    ["abuela", "elderly woman, grandmother"],
    ["niño", "young boy, child proportions, small stature"],
    ["niña", "young girl, child proportions, small stature"],
    ["child", "young child, child proportions, small stature"],
    ["kid", "young child, child proportions, small stature"],
    ["perro", "dog, canine, quadruped, fur"],
    ["dog", "dog, canine, quadruped, fur"],
    ["gato", "cat, feline, fur, tail"],
    ["cat", "cat, feline, fur, tail"],
    ["animal", "animal character, consistent animal anatomy"],
    ["glasses", "wearing glasses"],
    ["gafas", "wearing glasses"],
    ["mustache", "with a mustache"],
    ["bigote", "with a mustache"],
    ["tattoo", "detailed tattoos"],
    ["tatuaje", "detailed tattoos"],
    ["rain", "rain-slicked streets"],
    ["lluvia", "rain-slicked streets"],
    ["neon", "neon reflections"],
  ] as const;

  const lower = promptText.toLowerCase();
  for (const [needle, mapped] of visualKeywords) {
    if (lower.includes(needle) && !traits.some((t) => t.toLowerCase().includes(mapped))) {
      traits.push(mapped);
    }
  }

  return traits.join(", ").slice(0, 320);
}

interface ModelProfile {
  ckptName: string;
  samplerName: string;
  scheduler: string;
  cfg: number;
  stepsKey: number;
  stepsNormal: number;
  qualityPrefix: string;
  negativeExtra: string;
}

function selectModelProfile(promptText: string): ModelProfile {
  const checkpointsDir =
    process.env.COMFY_CHECKPOINTS_DIR ||
    "D:\\AI\\ComfyUI\\ComfyUI\\models\\checkpoints";

  const isCheckpointReady = (filename: string): boolean => {
    try {
      const fullPath = path.join(checkpointsDir, filename);
      if (!fs.existsSync(fullPath)) return false;
      const stats = fs.statSync(fullPath);
      return stats.size > 1_500_000_000;
    } catch {
      return false;
    }
  };

  const fallbackCkpt = "Illustrious-XL-v0.1.safetensors";
  const lower = promptText.toLowerCase();

  if (
    lower.includes("neon noir") ||
    lower.includes("superhero") ||
    lower.includes("classic horror")
  ) {
    const ckpt = isCheckpointReady("CHEYENNE_v20.safetensors")
      ? "CHEYENNE_v20.safetensors"
      : fallbackCkpt;
    return {
      ckptName: ckpt,
      samplerName: ckpt === "CHEYENNE_v20.safetensors" ? "dpmpp_2m" : "euler_ancestral",
      scheduler: ckpt === "CHEYENNE_v20.safetensors" ? "karras" : "normal",
      cfg: ckpt === "CHEYENNE_v20.safetensors" ? 4.0 : 5.5,
      stepsKey: 28,
      stepsNormal: 24,
      qualityPrefix:
        "graphic novel illustration, heavy ink lineart, dramatic chiaroscuro shadows, rich color contrast, single full illustration",
      negativeExtra:
        ", worst quality, low quality, blurry, bad anatomy, bad hands, text, speech bubble, caption, watermark, signature, multiple panels, split screen, collage, comic page layout, 3d render, photograph",
    };
  }

  if (lower.includes("wasteland") || lower.includes("apocalypse")) {
    const ckpt = isCheckpointReady("Juggernaut-XL_v9_RunDiffusionPhoto_v2.safetensors")
      ? "Juggernaut-XL_v9_RunDiffusionPhoto_v2.safetensors"
      : fallbackCkpt;
    return {
      ckptName: ckpt,
      samplerName: "dpmpp_2m_sde",
      scheduler: "karras",
      cfg: 5.5,
      stepsKey: 28,
      stepsNormal: 24,
      qualityPrefix:
        "dark graphic novel concept illustration, gritty post-apocalyptic atmosphere, inked shadows, dramatic lighting, single full illustration",
      negativeExtra:
        ", worst quality, low quality, blurry, bad anatomy, bad hands, text, speech bubble, watermark, multiple panels, split screen, collage, live-action photograph",
    };
  }

  if (
    lower.includes("comedy") ||
    lower.includes("slice of life") ||
    lower.includes("teen drama")
  ) {
    const ckpt = isCheckpointReady("ponyDiffusionV6XL_v6.safetensors")
      ? "ponyDiffusionV6XL_v6.safetensors"
      : fallbackCkpt;
    return {
      ckptName: ckpt,
      samplerName: "euler_ancestral",
      scheduler: "normal",
      cfg: 6.0,
      stepsKey: 28,
      stepsNormal: 24,
      qualityPrefix:
        ckpt === "ponyDiffusionV6XL_v6.safetensors"
          ? "score_9, score_8_up, score_7_up, expressive stylized anime illustration, clean lineart, vibrant lighting, single full illustration"
          : "masterpiece, best quality, newest, absurdres, expressive slice-of-life anime illustration, clean lineart, single full illustration",
      negativeExtra:
        ", score_6, score_5, score_4, worst quality, low quality, blurry, bad anatomy, bad hands, text, speech bubble, watermark, multiple panels, split screen, collage, 3d, photorealistic",
    };
  }

  return {
    ckptName: fallbackCkpt,
    samplerName: "euler_ancestral",
    scheduler: "normal",
    cfg: 5.5,
    stepsKey: 28,
    stepsNormal: 24,
    qualityPrefix:
      "masterpiece, best quality, newest, absurdres, highres, detailed anime illustration, crisp ink linework, dramatic lighting, single full illustration",
    negativeExtra:
      ", worst quality, low quality, oldest, early, displeasing, bad anatomy, bad hands, extra digits, fewer digits, blurry, text, speech bubble, Japanese text, watermark, signature, multiple panels, split screen, collage, comic page layout, 3d, photorealistic",
  };
}

async function generateComfyImageBase64(
  promptText: string
): Promise<{ mimeType: string; data: string }> {
  const comfyUrl = process.env.COMFYUI_URL || "http://127.0.0.1:8188";
  const workflowPath = path.join(process.cwd(), "comic_panel_api.json");

  if (!fs.existsSync(workflowPath)) {
    throw new Error("No se encontró comic_panel_api.json en la raíz del proyecto.");
  }

  const workflow = JSON.parse(fs.readFileSync(workflowPath, "utf-8"));
  const profile = selectModelProfile(promptText);
  const envGuideAnchor = (process.env.COMFY_GUIDE_ANCHOR || "").trim();
  const guideAnchor = (
    activeHeroDescription ||
    lastGuideDescription ||
    envGuideAnchor ||
    "consistent character design, clear proportions"
  ).trim();

  const cleanScene = promptText
    .replace(/REFERENCE\s*\d+\s*\[[^\]]+\]:?/gi, "")
    .replace(/\b(comic book panel|vertical comic panel|comic book cover|manga page)\b/gi, "")
    .replace(/\[?HERO\]?/gi, guideAnchor)
    .replace(/\bthe hero\b/gi, guideAnchor)
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 800);

  const guideTraits = extractGuideTraits(promptText);

  const isAnimalGuide =
    /\b(animal|dog|perro|cat|gato|wolf|lobo|bird|pájaro|fox|zorro|quadruped|fur)\b/i.test(
      `${guideAnchor} ${guideTraits} ${cleanScene}`
    );

  const isChildRequested = /\b(child|kid|little girl|little boy|toddler|niño|niña)\b/i.test(
    `${guideAnchor} ${cleanScene}`
  );
  const isElderlyRequested = /\b(elderly|old woman|old man|aged|wrinkled|anciana|abuela)\b/i.test(
    `${guideAnchor} ${cleanScene}`
  );
  const ageGuardNeg = [
    !isChildRequested ? "child, kid, little girl, little boy, child proportions" : "",
    !isElderlyRequested ? "elderly, wrinkled, aged" : "",
  ]
    .filter(Boolean)
    .join(", ");

  const shotFramings = [
    "dramatic dutch angle, dynamic action pose in motion, cinematic depth of field, environmental storytelling",
    "over-the-shoulder perspective looking toward the destination, rich foreground and background details",
    "extreme low-angle worm's-eye view, towering architecture and dramatic sky, foreshortened perspective",
    "close-up expressive reaction shot, intense emotion, dramatic rim lighting, detailed background elements",
    "wide panoramic establishing shot, character exploring a vast detailed environment, atmospheric perspective",
    "dynamic side-profile tracking shot, mid-stride movement, wind and motion particles, rich scenery",
    "high-angle bird's-eye view looking down at the scene, intricate floor and environmental layout",
    "two-shot interaction with secondary elements and props in the foreground, storytelling composition",
  ];
  const seed = Math.floor(Math.random() * 1_000_000_000);
  const framing = shotFramings[seed % shotFramings.length];

  const isKeyPage =
    /\b(cover|portada|page\s*1\b|p[aá]gina\s*1\b|hero|title|climax|final)\b/i.test(
      promptText
    );

  const consistencyBlock = guideTraits ? `${guideTraits}, ` : "";
  const formattedPrompt = `${profile.qualityPrefix}, ${guideAnchor}, ${consistencyBlock}${framing}, ${cleanScene}`;

  console.log("[ComfyUI Prompt]:", formattedPrompt.slice(0, 260));

  const entries = Object.entries(workflow) as Array<[string, any]>;

  for (const [, node] of entries) {
    if (node?.class_type === "CheckpointLoaderSimple" && node?.inputs) {
      node.inputs.ckpt_name = profile.ckptName;
    }
    if (node?.class_type === "EmptyLatentImage" && node?.inputs) {
      node.inputs.width = isKeyPage ? 832 : 640;
      node.inputs.height = isKeyPage ? 1216 : 960;
    }
  }

  const ksamplerEntry =
    entries.find(([, node]) => node?.class_type === "KSampler") ||
    (workflow["70"] ? ["70", workflow["70"]] : undefined);

  if (ksamplerEntry?.[1]?.inputs) {
    ksamplerEntry[1].inputs.seed = seed;
    ksamplerEntry[1].inputs.steps = isKeyPage ? profile.stepsKey : profile.stepsNormal;
    ksamplerEntry[1].inputs.cfg = profile.cfg;
    ksamplerEntry[1].inputs.sampler_name = profile.samplerName;
    ksamplerEntry[1].inputs.scheduler = profile.scheduler;

    const posRef = ksamplerEntry[1].inputs.positive;
    const posNodeId = Array.isArray(posRef) ? String(posRef[0]) : undefined;
    if (
      posNodeId &&
      workflow[posNodeId]?.inputs &&
      typeof workflow[posNodeId].inputs.text === "string"
    ) {
      workflow[posNodeId].inputs.text = formattedPrompt;
    } else if (workflow["67"]?.inputs) {
      workflow["67"].inputs.text = formattedPrompt;
    }

    const negRef = ksamplerEntry[1].inputs.negative;
    const negNodeId = Array.isArray(negRef) ? String(negRef[0]) : undefined;
    const animalNeg = isAnimalGuide
      ? ", anthropomorphic, human body, standing upright like human"
      : "";
    const extraAgeBlock = ageGuardNeg ? `, ${ageGuardNeg}` : "";
    if (
      negNodeId &&
      workflow[negNodeId]?.inputs &&
      typeof workflow[negNodeId].inputs.text === "string"
    ) {
      if (!workflow[negNodeId].inputs.text.includes("multiple panels")) {
        workflow[negNodeId].inputs.text += `${profile.negativeExtra}${animalNeg}${extraAgeBlock}`;
      }
    }
  } else if (workflow["67"]?.inputs) {
    workflow["67"].inputs.text = formattedPrompt;
  }

  const saveImageNodeIds = entries
    .filter(([, node]) => node?.class_type === "SaveImage")
    .map(([id]) => id);

  const queueRes = await fetch(`${comfyUrl}/prompt`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: workflow }),
  });

  if (!queueRes.ok) {
    const errText = await queueRes.text();
    throw new Error(`ComfyUI /prompt error (${queueRes.status}): ${errText}`);
  }

  const { prompt_id } = (await queueRes.json()) as { prompt_id: string };
  if (!prompt_id) {
    throw new Error("ComfyUI no devolvió un prompt_id.");
  }

  for (let i = 0; i < 180; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    const histRes = await fetch(`${comfyUrl}/history/${prompt_id}`);
    if (!histRes.ok) continue;

    const histData: any = await histRes.json();
    const job = histData?.[prompt_id];
    if (!job) continue;

    if (job.status?.status_str === "error") {
      throw new Error(`ComfyUI falló ejecutando el nodo: ${JSON.stringify(job.status)}`);
    }

    const outputs = job.outputs || {};
    const preferredOut =
      saveImageNodeIds
        .map((id) => outputs[id])
        .find((o: any) => Array.isArray(o?.images) && o.images.length > 0) ||
      outputs["9"] ||
      Object.values(outputs).find(
        (o: any) => Array.isArray(o?.images) && o.images.length > 0
      );
    const imgInfo = preferredOut?.images?.[0];

    if (imgInfo?.filename) {
      const params = new URLSearchParams({
        filename: imgInfo.filename,
        subfolder: imgInfo.subfolder || "",
        type: imgInfo.type || "output",
      });
      const viewRes = await fetch(`${comfyUrl}/view?${params.toString()}`);
      if (!viewRes.ok) {
        throw new Error(`Error descargando imagen de ComfyUI (${viewRes.status})`);
      }
      const arrayBuf = await viewRes.arrayBuffer();
      const base64 = Buffer.from(arrayBuf).toString("base64");
      const mimeType = viewRes.headers.get("content-type") || "image/png";
      return { mimeType, data: base64 };
    }
  }

  throw new Error("Tiempo de espera agotado esperando la imagen de ComfyUI.");
}

async function resolveImageData(promptText: string) {
  try {
    return await generateComfyImageBase64(promptText);
  } catch (comfyErr: any) {
    console.warn("[ComfyUI Fallback -> SVG]:", comfyErr?.message || comfyErr);
    return {
      mimeType: "image/svg+xml",
      data: buildStoryboardPanelBase64(promptText),
    };
  }
}

const chats = new BoundedMap<string, any>(200);

async function startServer() {
  const app = express();
  app.set("trust proxy", 2);
  const PORT = Number(process.env.PORT) || 3000;

  app.use(express.json({ limit: "50mb" }));
  app.use(express.urlencoded({ limit: "50mb", extended: true }));
  app.use((req, _res, next) => {
    if (req.body && typeof req.body === "object") {
      req.body = stripHttpOptions(req.body);
    }
    next();
  });

  for (const dir of ["examples", "assets", "public"]) {
    const dirPath = path.join(process.cwd(), dir);
    if (fs.existsSync(dirPath)) {
      app.use(`/${dir}`, express.static(dirPath));
    }
  }

  app.get("/api/health", (_req, res) => {
    res.json({ status: "ok", mode: "local-ollama-comfyui" });
  });

  app.post("/api/extract-pdf", async (req, res): Promise<any> => {
    try {
      const rawBase64 = String(req.body?.base64 || req.body?.pdfBase64 || "")
        .replace(/^data:application\/pdf;base64,/i, "")
        .trim();

      if (!rawBase64) {
        return res.status(400).json({ error: "Falta el contenido base64 del PDF." });
      }

      const pdfBuffer = Buffer.from(rawBase64, "base64");
      let extractedText = "";
      let pageCount = 0;

      try {
        const mod: any = await import("pdf-parse");
        if (typeof mod === "function") {
          const parsed = await mod(pdfBuffer);
          pageCount = parsed?.numpages || 0;
          extractedText = String(parsed?.text || "");
        } else if (typeof mod?.default === "function") {
          const parsed = await mod.default(pdfBuffer);
          pageCount = parsed?.numpages || 0;
          extractedText = String(parsed?.text || "");
        } else if (typeof mod?.PDFParse === "function") {
          const parser = new mod.PDFParse({ data: pdfBuffer });
          const textResult = await parser.getText();
          const infoResult = await parser.getInfo().catch(() => null);
          pageCount =
            infoResult?.total || infoResult?.numpages || textResult?.pages?.length || 0;
          extractedText = String(textResult?.text || "");
          if (typeof parser.destroy === "function") {
            await parser.destroy().catch(() => {});
          }
        }
      } catch (parseErr: any) {
        console.warn("[Backend] pdf-parse fallback:", parseErr?.message || parseErr);
      }

      if (!extractedText.trim()) {
        extractedText = extractRawPdfFallbackText(pdfBuffer);
      }

      if (!pageCount && pdfBuffer.length > 0) {
        const pagesMatch = pdfBuffer.toString("latin1").match(/\/Type\s*\/Page\b/g);
        pageCount = pagesMatch ? pagesMatch.length : extractedText.trim() ? 1 : 0;
      }

      extractedText = extractedText
        .replace(/\\documentclass(\[[^\]]*\])?\{[^}]*\}/g, " ")
        .replace(/\\usepackage(\[[^\]]*\])?\{[^}]*\}/g, " ")
        .replace(/\\babelprovide(\[[^\]]*\])?\{[^}]*\}/g, " ")
        .replace(/\\babelfont(\[[^\]]*\])?\{[^}]*\}\{[^}]*\}/g, " ")
        .replace(/\\begin\{document\}|\\end\{document\}/g, " ")
        .replace(/\\section\*?\{([^}]*)\}/g, "$1. ")
        .replace(/\\textit\{``([^}]*)''\}/g, '"$1"')
        .replace(/\\textit\{([^}]*)\}/g, '"$1"')
        .replace(/\\[a-zA-Z]+\*?(\[[^\]]*\])?\{([^}]*)\}/g, "$2")
        .replace(/\\[a-zA-Z]+\*?/g, " ")
        .replace(/[{}]/g, " ")
        .replace(/--\s*\d+\s*of\s*\d+\s*--/g, " ")
        .replace(/\s+/g, " ")
        .trim();

      return res.json({
        text: extractedText,
        pageCount,
        charCount: extractedText.length,
        isScannedOrEmpty: extractedText.length < 40,
      });
    } catch (error: any) {
      console.error("[Backend] /api/extract-pdf error:", error);
      return res
        .status(500)
        .json({ error: error.message || "Error al extraer texto del PDF." });
    }
  });

  app.post("/api/generate-content", async (req, res): Promise<any> => {
    try {
      const { contents, config } = req.body || {};
      const ollamaUrl = process.env.OLLAMA_URL || "http://localhost:11434";
      const ollamaModel = process.env.OLLAMA_MODEL || "qwen2.5:14b";
      const promptText = extractPromptText(contents);
      const guideVisualSummary = await analyzeGuideImageIfPresent(contents, ollamaUrl);

      const modelName = String(req.body?.model || "");
      const wantsImage =
        (Array.isArray(config?.responseModalities) &&
          config.responseModalities.includes("IMAGE")) ||
        Boolean(config?.imageConfig) ||
        /image/i.test(modelName);

      if (wantsImage) {
        const img = await resolveImageData(promptText);
        return res.json(
          serializeGenerateContentResponse({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      inlineData: {
                        mimeType: img.mimeType,
                        data: img.data,
                      },
                    },
                  ],
                },
              },
            ],
          })
        );
      }

      const baseSystem =
        typeof config?.systemInstruction === "string"
          ? config.systemInstruction
          : "Eres un guionista experto de cómics. Responde únicamente con JSON válido.";

      const schemaHint = config?.responseSchema
        ? `\nDebes cumplir estrictamente con esta estructura JSON:\n${JSON.stringify(config.responseSchema)}`
        : "";

      const heroIdentityRule = guideVisualSummary
        ? `\nIDENTIDAD VISUAL OBLIGATORIA DEL PROTAGONISTA (HERO): ${guideVisualSummary}. En el campo "scene" (en inglés), describe siempre explícitamente al protagonista con estos rasgos físicos en lugar de escribir solo la palabra "HERO".`
        : "";

      const systemInstruction = `${baseSystem}
REGLAS OBLIGATORIAS DE GUION:
1. Respeta estrictamente el protagonista y los personajes descritos en la historia y la referencia visual (mantén coherente la edad, rasgos y género del protagonista en todas las escenas).${heroIdentityRule}
2. Cada página/viñeta DEBE incluir diálogos dinámicos entre personajes o monólogos internos y cuadros de narración (nunca dejes los campos de diálogo vacíos).${schemaHint}`;

      const wantsJson =
        config?.responseMimeType === "application/json" ||
        Boolean(config?.responseSchema);

      const ollamaResponse = await fetch(`${ollamaUrl}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: ollamaModel,
          stream: false,
          ...(wantsJson ? { format: "json" } : {}),
          messages: [
            { role: "system", content: systemInstruction },
            { role: "user", content: promptText },
          ],
        }),
      });

      if (!ollamaResponse.ok) {
        const errText = await ollamaResponse.text();
        throw new Error(`Ollama error (${ollamaResponse.status}): ${errText}`);
      }

      const ollamaData: any = await ollamaResponse.json();
      const rawGeneratedText = ollamaData?.message?.content || "{}";
      const generatedText = wantsJson
        ? ensureComicDialogues(rawGeneratedText)
        : rawGeneratedText;

      return res.json(
        serializeGenerateContentResponse({
          candidates: [
            {
              content: {
                parts: [{ text: generatedText }],
              },
            },
          ],
          text: generatedText,
        })
      );
    } catch (error: any) {
      console.error("[Backend] /api/generate-content error:", error);
      return res
        .status(500)
        .json({ error: error.message || "Failed to generate content." });
    }
  });

  app.post("/api/generate-content-stream", async (req, res): Promise<any> => {
    try {
      const { contents, config } = req.body || {};
      const ollamaUrl = process.env.OLLAMA_URL || "http://localhost:11434";
      const ollamaModel = process.env.OLLAMA_MODEL || "qwen2.5:14b";
      const promptText = extractPromptText(contents);
      const systemInstruction =
        typeof config?.systemInstruction === "string"
          ? config.systemInstruction
          : "Eres un guionista experto de cómics.";

      const ollamaResponse = await fetch(`${ollamaUrl}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: ollamaModel,
          stream: false,
          messages: [
            { role: "system", content: systemInstruction },
            { role: "user", content: promptText },
          ],
        }),
      });

      if (!ollamaResponse.ok) {
        const errText = await ollamaResponse.text();
        throw new Error(`Ollama error (${ollamaResponse.status}): ${errText}`);
      }

      const ollamaData: any = await ollamaResponse.json();
      const generatedText = ollamaData?.message?.content || "";

      res.setHeader("Content-Type", "application/x-ndjson");
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("Connection", "keep-alive");
      res.write(
        JSON.stringify(
          serializeGenerateContentResponse({
            candidates: [{ content: { parts: [{ text: generatedText }] } }],
            text: generatedText,
          })
        ) + "\n"
      );
      res.end();
    } catch (error: any) {
      console.error("[Backend] /api/generate-content-stream error:", error);
      if (!res.headersSent) {
        return res
          .status(500)
          .json({ error: error.message || "Failed to stream content." });
      }
      res.end();
    }
  });

  app.post("/api/chat-message", async (req, res): Promise<any> => {
    try {
      const { sessionId, config, history, message } = req.body || {};
      const ollamaUrl = process.env.OLLAMA_URL || "http://localhost:11434";
      const ollamaModel = process.env.OLLAMA_MODEL || "qwen2.5:14b";

      const prevHistory = Array.isArray(history)
        ? history.map((h: any) => ({
            role: h?.role === "model" ? "assistant" : h?.role || "user",
            content: extractPromptText(h?.parts ?? h?.content ?? h),
          }))
        : [];

      const messages: Array<{ role: string; content: string }> = [];
      if (typeof config?.systemInstruction === "string") {
        messages.push({ role: "system", content: config.systemInstruction });
      }
      messages.push(...prevHistory);
      messages.push({ role: "user", content: extractPromptText(message) });

      if (sessionId) chats.set(String(sessionId), messages);

      const ollamaResponse = await fetch(`${ollamaUrl}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: ollamaModel,
          stream: false,
          messages,
        }),
      });

      if (!ollamaResponse.ok) {
        const errText = await ollamaResponse.text();
        throw new Error(`Ollama error (${ollamaResponse.status}): ${errText}`);
      }

      const ollamaData: any = await ollamaResponse.json();
      const generatedText = ollamaData?.message?.content || "";

      return res.json(
        serializeGenerateContentResponse({
          candidates: [{ content: { parts: [{ text: generatedText }] } }],
          text: generatedText,
        })
      );
    } catch (error: any) {
      console.error("[Backend] /api/chat-message error:", error);
      return res
        .status(500)
        .json({ error: error.message || "Failed to send chat message." });
    }
  });

  app.post("/api/chat-stream", async (_req, res): Promise<any> => {
    return res.status(501).json({ error: "Chat stream not used in local mode." });
  });

  app.post("/api/generate-images", async (req, res): Promise<any> => {
    try {
      const promptText = extractPromptText(
        req.body?.prompt ?? req.body?.contents ?? ""
      );
      const img = await resolveImageData(promptText);
      return res.json({
        generatedImages: [
          {
            image: {
              imageBytes: img.data,
              mimeType: img.mimeType,
            },
          },
        ],
      });
    } catch (error: any) {
      console.error("[Backend] /api/generate-images error:", error);
      return res
        .status(500)
        .json({ error: error.message || "Failed to generate images." });
    }
  });

  app.post("/api/generate-videos", (_req, res) => {
    res.status(501).json({ error: "Video generation disabled in local mode." });
  });

  app.post("/api/videos-operation", (_req, res) => {
    res.status(501).json({ error: "Video polling disabled in local mode." });
  });

  app.get("/api/video-download", (_req, res) => {
    res.status(404).json({ error: "Video download is not enabled." });
  });

  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(["/server.cjs", "/server.cjs.map"], (_req: any, res: any) =>
      res.status(404).end()
    );
    app.use(express.static(distPath));
    app.use((_req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`[Backend] Server running on http://localhost:${PORT}`);
  });
}

startServer();