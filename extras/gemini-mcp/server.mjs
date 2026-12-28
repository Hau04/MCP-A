#!/usr/bin/env node
// gemini-mcp: tiny dependency-free MCP (stdio) server in front of gemini-web2api
// (https://github.com/Hau04/gemini-web2api). Part of MCP-A's on-demand extras.
//   - gemini_enterprise_chat -> Gemini Enterprise (main gemini-web2api account)
//   - gemini_generate_image  -> consumer gemini.google.com (separate image account)
//   - gemini_status          -> quick reachability / model check
// Settings come from environment variables or from config.json next to this file
// (environment wins). config.json holds an API key: keep it private, never commit it.
//   GEMINI_API_BASE      / apiBase       e.g. http://192.168.1.50:8081 (gemini-web2api root)
//   GEMINI_API_KEY       / apiKey        one of gemini-web2api's api_keys
//   GEMINI_CHAT_ACCOUNT  / chatAccount   account id for Enterprise chat ("" = default)
//   GEMINI_IMAGE_ACCOUNT / imageAccount  account id for images (default "img")
//   GEMINI_CHAT_MODEL    / chatModel     default chat model (default "gemini-4-neon")
//   GEMINI_IMAGE_MODEL   / imageModel    default image model ("" = server default)
//   GEMINI_OUT_DIR       / outDir        where images are saved (default ./outputs)
//   GEMINI_TIMEOUT_SEC   / timeoutSec    per request timeout (default 300)

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_FILE = path.join(HERE, "config.json");
// Settings are read on every call, so a config.json written while the server runs is used at once.
let BASE, KEY, CHAT_ACCOUNT, IMAGE_ACCOUNT, CHAT_MODEL, IMAGE_MODEL, OUT_DIR, TIMEOUT_MS;
function loadSettings() {
  let fileConfig = {};
  try { fileConfig = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8").replace(/^\uFEFF/, "")) || {}; } catch { fileConfig = {}; }
  const setting = (envName, key, fallback) => {
    const v = process.env[envName];
    if (v !== undefined && v !== "") return v;
    if (fileConfig[key] !== undefined && fileConfig[key] !== null) return String(fileConfig[key]);
    return fallback;
  };
  BASE = String(setting("GEMINI_API_BASE", "apiBase", "")).replace(/\/+$/, "").replace(/\/v1$/i, "");
  KEY = setting("GEMINI_API_KEY", "apiKey", "");
  CHAT_ACCOUNT = String(setting("GEMINI_CHAT_ACCOUNT", "chatAccount", "")).trim();
  IMAGE_ACCOUNT = String(setting("GEMINI_IMAGE_ACCOUNT", "imageAccount", "img")).trim();
  CHAT_MODEL = setting("GEMINI_CHAT_MODEL", "chatModel", "gemini-4-neon");
  IMAGE_MODEL = setting("GEMINI_IMAGE_MODEL", "imageModel", "");
  OUT_DIR = setting("GEMINI_OUT_DIR", "outDir", path.join(HERE, "outputs"));
  TIMEOUT_MS = (Number(setting("GEMINI_TIMEOUT_SEC", "timeoutSec", "300")) || 300) * 1000;
}
loadSettings();

function requireConfig() {
  if (BASE) return;
  throw new Error(
    "gemini-mcp is not configured yet. AI agent: ask the user for the address of their gemini-web2api server " +
    "(e.g. http://192.168.1.50:8081) and one of its API keys. Then write them as JSON " +
    '{"apiBase": "<address>", "apiKey": "<key>"} to ' + CONFIG_FILE +
    " (optional: chatAccount, imageAccount, chatModel), then call the tool again. Never print the key.");
}

const SERVER_INFO = { name: "gemini-mcp", version: "1.1.0" };

function apiRoot(account) {
  return account && account !== "default" ? `${BASE}/a/${encodeURIComponent(account)}/v1` : `${BASE}/v1`;
}

async function api(account, route, body, method = "POST") {
  requireConfig();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(apiRoot(account) + route, {
      method,
      headers: { "Content-Type": "application/json", ...(KEY ? { Authorization: `Bearer ${KEY}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = { raw: text }; }
    if (!res.ok || data.error) {
      const msg = (data.error && (data.error.message || JSON.stringify(data.error))) || text.slice(0, 500);
      throw new Error(`gemini-web2api HTTP ${res.status}: ${String(msg).slice(0, 800)}`);
    }
    return data;
  } catch (e) {
    if (e.name === "AbortError") throw new Error(`timed out after ${TIMEOUT_MS / 1000}s`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

const TOOLS = [
  {
    name: "gemini_enterprise_chat",
    description: "Ask Gemini Enterprise (unlimited chat) a question and get the text answer. Use model gemini-4-neon (default) or gemini-auto.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "The message to send." },
        system: { type: "string", description: "Optional system instruction." },
        model: { type: "string", description: "Model id (default gemini-4-neon). Others may be disabled by the org." },
        new_chat: { type: "boolean", description: "Start a fresh conversation (default true)." },
      },
      required: ["prompt"],
    },
  },
  {
    name: "gemini_generate_image",
    description: "Generate image(s) with consumer Gemini web (gemini.google.com, newest image model) and save them as PNG files on this PC. Returns the saved file paths.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "What to draw." },
        output_path: { type: "string", description: "Optional file path for the first image (.png). Default: outputs folder." },
        n: { type: "integer", description: "Number of images (default 1)." },
        aspect_ratio: { type: "string", description: "Optional, e.g. 16:9, 1:1, 9:16." },
        model: { type: "string", description: "Optional model id (default: server default)." },
      },
      required: ["prompt"],
    },
  },
  {
    name: "gemini_status",
    description: "Check that gemini-web2api is reachable for the chat and image accounts.",
    inputSchema: { type: "object", properties: {} },
  },
];

async function chat(args) {
  const prompt = String(args.prompt || "").trim();
  if (!prompt) throw new Error("prompt is required");
  let model = String(args.model || CHAT_MODEL);
  if (args.new_chat !== false && !model.includes("@new")) model += "@new";
  const messages = [];
  if (args.system) messages.push({ role: "system", content: String(args.system) });
  messages.push({ role: "user", content: prompt });
  const data = await api(CHAT_ACCOUNT, "/chat/completions", { model, messages });
  const text = data.choices?.[0]?.message?.content ?? "";
  return `${text}\n\n[model: ${data.model || model}]`;
}

function uniquePath(dir, stem, i) {
  const ts = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "-");
  return path.join(dir, `${stem}-${ts}${i ? "-" + (i + 1) : ""}.png`);
}

async function image(args) {
  const prompt = String(args.prompt || "").trim();
  if (!prompt) throw new Error("prompt is required");
  const body = { prompt, response_format: "b64_json", n: Math.max(1, Math.min(4, Number(args.n) || 1)) };
  if (args.model || IMAGE_MODEL) body.model = String(args.model || IMAGE_MODEL);
  if (args.aspect_ratio) body.aspect_ratio = String(args.aspect_ratio);
  const data = await api(IMAGE_ACCOUNT, "/images/generations", body);
  const items = Array.isArray(data.data) ? data.data : [];
  if (!items.length) throw new Error("no image returned: " + JSON.stringify(data).slice(0, 400));
  const saved = [];
  for (let i = 0; i < items.length; i++) {
    let buf;
    if (items[i].b64_json) buf = Buffer.from(items[i].b64_json, "base64");
    else if (items[i].url) {
      const r = await fetch(items[i].url);
      if (!r.ok) throw new Error(`image download HTTP ${r.status}`);
      buf = Buffer.from(await r.arrayBuffer());
    } else continue;
    let file = i === 0 && args.output_path ? String(args.output_path) : null;
    if (file && i > 0) file = file.replace(/(\.\w+)?$/, `-${i + 1}$1`);
    if (!file) file = uniquePath(OUT_DIR, "gemini", i);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, buf);
    saved.push(`${file} (${buf.length} bytes)`);
  }
  const note = items[0].revised_prompt ? `\nrevised prompt: ${items[0].revised_prompt}` : "";
  return `Saved ${saved.length} image(s):\n${saved.join("\n")}${note}`;
}

async function status() {
  const out = [];
  for (const [label, acc] of [["chat", CHAT_ACCOUNT], ["image", IMAGE_ACCOUNT]]) {
    try {
      const d = await api(acc, "/models", null, "GET");
      out.push(`${label} (${acc || "default"}): ok, ${d.data?.length ?? 0} models`);
    } catch (e) {
      out.push(`${label} (${acc || "default"}): ${e.message}`);
    }
  }
  return `gemini-web2api ${BASE || "(not configured)"}\n${out.join("\n")}`;
}

// ---- minimal MCP stdio (newline-delimited JSON-RPC 2.0) ----
function send(msg) { process.stdout.write(JSON.stringify(msg) + "\n"); }
function reply(id, result) { send({ jsonrpc: "2.0", id, result }); }
function fail(id, code, message) { send({ jsonrpc: "2.0", id, error: { code, message } }); }

async function handle(msg) {
  const { id, method, params } = msg;
  if (method === "initialize") {
    return reply(id, {
      protocolVersion: params?.protocolVersion || "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: SERVER_INFO,
    });
  }
  if (method === "ping") return reply(id, {});
  if (method === "tools/list") return reply(id, { tools: TOOLS });
  if (method === "tools/call") {
    loadSettings();
    const name = params?.name;
    const args = params?.arguments || {};
    try {
      let text;
      if (name === "gemini_enterprise_chat") text = await chat(args);
      else if (name === "gemini_generate_image") text = await image(args);
      else if (name === "gemini_status") text = await status();
      else return fail(id, -32602, `unknown tool: ${name}`);
      return reply(id, { content: [{ type: "text", text }] });
    } catch (e) {
      return reply(id, { content: [{ type: "text", text: `Error: ${e.message}` }], isError: true });
    }
  }
  if (id !== undefined && id !== null) fail(id, -32601, `method not found: ${method}`);
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let nl;
  while ((nl = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    handle(msg).catch((e) => { if (msg.id != null) fail(msg.id, -32603, e.message); });
  }
});
process.stdin.on("end", () => process.exit(0));
