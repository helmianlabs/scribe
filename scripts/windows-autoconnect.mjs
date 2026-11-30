#!/usr/bin/env node
/**
 * ScribeMem One-Button Auto-Connect Helper (Node.js / Cross-Platform)
 * Automatically configures Cursor, Claude Desktop, Claude Code, and Codex.
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const isWindows = process.platform === "win32";
const userHome = os.homedir();
const appData = process.env.APPDATA || (isWindows ? path.join(userHome, "AppData", "Roaming") : path.join(userHome, ".config"));

const historyPath = path.join(userHome, ".scribemem-autoconnect-history.json");

const clients = [
  {
    name: "Claude Desktop",
    path: path.join(appData, "Claude", "claude_desktop_config.json"),
  },
  {
    name: "Claude Code",
    path: path.join(userHome, ".claude", "mcp.json"),
  },
  {
    name: "Cursor",
    path: path.join(userHome, ".cursor", "mcp.json"),
  },
  {
    name: "Codex",
    path: path.join(userHome, ".codex", "config.json"),
  },
];

export function autoConnect({ mcpUrl, token, undo = false }) {
  if (undo) {
    if (!fs.existsSync(historyPath)) {
      throw new Error(`No backup history found at ${historyPath}`);
    }
    const history = JSON.parse(fs.readFileSync(historyPath, "utf8"));
    let restored = 0;
    for (const b of history.backups) {
      if (fs.existsSync(b.backupPath)) {
        fs.copyFileSync(b.backupPath, b.targetPath);
        restored++;
      }
    }
    fs.unlinkSync(historyPath);
    return { status: "undone", restored };
  }

  if (!mcpUrl) {
    throw new Error("mcpUrl is required");
  }

  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backups = [];
  let configured = 0;

  for (const client of clients) {
    const targetDir = path.dirname(client.path);
    const fileExists = fs.existsSync(client.path);
    const dirExists = fs.existsSync(targetDir);

    if (fileExists || dirExists) {
      let config = {};
      if (fileExists) {
        const backupPath = `${client.path}.${timestamp}.bak`;
        fs.copyFileSync(client.path, backupPath);
        backups.push({ client: client.name, targetPath: client.path, backupPath });
        try {
          config = JSON.parse(fs.readFileSync(client.path, "utf8"));
        } catch {
          config = {};
        }
      } else {
        fs.mkdirSync(targetDir, { recursive: true });
      }

      config.mcpServers = config.mcpServers || {};
      const entry = { url: mcpUrl };
      if (token) {
        entry.headers = { Authorization: `Bearer ${token}` };
      }
      config.mcpServers.scribemem = entry;

      fs.writeFileSync(client.path, JSON.stringify(config, null, 2), "utf8");
      configured++;
    }
  }

  if (backups.length > 0) {
    fs.writeFileSync(historyPath, JSON.stringify({ timestamp, backups }, null, 2), "utf8");
  }

  return { status: "success", configured, backups: backups.length };
}

// Run as CLI if called directly
if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  const args = process.argv.slice(2);
  const isUndo = args.includes("--undo");
  const urlIdx = args.findIndex(a => a.startsWith("http://") || a.startsWith("https://"));
  const mcpUrl = urlIdx !== -1 ? args[urlIdx] : process.env.SCRIBEMEM_URL;
  const token = process.env.SCRIBEMEM_TOKEN || "";

  try {
    const res = autoConnect({ mcpUrl, token, undo: isUndo });
    console.log("AutoConnect result:", res);
  } catch (err) {
    console.error("Error:", err.message);
    process.exit(1);
  }
}
