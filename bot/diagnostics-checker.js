#!/usr/bin/env node
/**
 * diagnostics-checker.js — мониторинг VPN-сервисов
 *
 * Cron: каждые 5 минут
 *
 * Что проверяет:
 *  - pm2: vpn-api, vpn-bot (online?)
 *  - systemd: xray (active?)
 *  - диск: занято > 90%?
 *  - логи: новые ошибки за последние 5 минут (429/502/FATAL)
 *
 * Как работает:
 *  - состояние вкл/выкл — diagnostics-state.json (кнопки "Админ-панель → Диагностика")
 *  - дедупликация — diagnostics-active.json: один тип проблемы = одно сообщение
 *  - при восстановлении шлёт "✅ восстановлено"
 *  - все события пишутся в /home/xray-vpn/alerts.log (кнопка "Мониторинг")
 *
 * Секреты (токен, admin id) читаются из .env, в код не вписываются.
 */

import fs from "fs";
import { execSync } from "child_process";
import dotenv from "dotenv";

dotenv.config({ path: "/home/yaronetworktool-bot/.env" });

const STATE_FILE = "/home/yaronetworktool-bot/bot/diagnostics-state.json";
const ACTIVE_FILE = "/home/yaronetworktool-bot/bot/diagnostics-active.json";
const ALERTS_LOG = "/home/xray-vpn/alerts.log";
const BOT_ERROR_LOG = "/root/.pm2/logs/vpn-bot-error.log";
const API_ERROR_LOG = "/root/.pm2/logs/vpn-api-error.log";

const TG_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "";
const TG_ADMIN = process.env.TELEGRAM_ADMIN_ID || "";

const DISK_THRESHOLD = 90; // %
const LOG_WINDOW_MS = 5 * 60 * 1000; // проверяем ошибки за 5 минут

// ---------------------------------------------------------------------------
// Утилиты
// ---------------------------------------------------------------------------

function readJSON(file, fallback) {
  try {
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    console.error(`[DIAG] Не удалось прочитать ${file}:`, e.message);
  }
  return fallback;
}

function writeJSON(file, data) {
  try {
    fs.writeFileSync(file, JSON.stringify(data, null, 2));
  } catch (e) {
    console.error(`[DIAG] Не удалось записать ${file}:`, e.message);
  }
}

function appendAlert(line) {
  try {
    fs.appendFileSync(ALERTS_LOG, `${new Date().toISOString()} ${line}\n`);
  } catch (e) {
    console.error("[DIAG] Не удалось записать алерт:", e.message);
  }
}

async function sendToAdmin(text) {
  if (!TG_TOKEN || !TG_ADMIN) {
    console.error("[DIAG] TELEGRAM_BOT_TOKEN/TELEGRAM_ADMIN_ID не заданы — сообщение не отправлено");
    return false;
  }
  try {
    execSync(
      `curl -s -m 10 "https://api.telegram.org/bot${TG_TOKEN}/sendMessage" ` +
        `--data-urlencode "chat_id=${TG_ADMIN}" ` +
        `--data-urlencode "text=${text.replace(/"/g, "'")}" ` +
        `--data-urlencode "parse_mode=HTML" > /dev/null 2>&1 || true`,
      { shell: "/bin/bash", timeout: 15000 }
    );
    return true;
  } catch (e) {
    console.error("[DIAG] Ошибка отправки в Telegram:", e.message);
    return false;
  }
}

function run(cmd, timeout = 10000) {
  try {
    return execSync(cmd, { shell: "/bin/bash", timeout, encoding: "utf8" }).trim();
  } catch (e) {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Проверки → массив проблем [{ id, text }]
// ---------------------------------------------------------------------------

function checkPM2() {
  const problems = [];
  try {
    const out = run("pm2 jlist", 15000);
    if (!out) {
      problems.push({ id: "pm2-unavailable", text: "⚠️ <b>pm2 недоступен</b> — не удалось получить список процессов" });
      return problems;
    }
    const list = JSON.parse(out);
    for (const name of ["vpn-api", "vpn-bot"]) {
      const proc = list.find((p) => p.name === name);
      if (!proc) {
        problems.push({ id: `pm2-${name}-missing`, text: `🔴 Процесс <b>${name}</b> не найден в pm2` });
      } else if (proc.pm2_env.status !== "online") {
        problems.push({ id: `pm2-${name}-down`, text: `🔴 Процесс <b>${name}</b> в статусе <code>${proc.pm2_env.status}</code>` });
      }
    }
  } catch (e) {
    problems.push({ id: "pm2-error", text: `⚠️ Ошибка проверки pm2: ${e.message}` });
  }
  return problems;
}

function checkXray() {
  const out = run("systemctl is-active xray");
  if (out !== "active") {
    return [{ id: "xray-down", text: `🔴 Служба <b>xray</b> неактивна (<code>${out || "unknown"}</code>)` }];
  }
  return [];
}

function checkDisk() {
  const out = run("df -h / | awk 'NR==2 {gsub(\"%\",\"\",$5); print $5}'");
  const used = parseInt(out, 10);
  if (!Number.isNaN(used) && used >= DISK_THRESHOLD) {
    return [{ id: "disk-high", text: `🔴 Диск заполнен на <b>${used}%</b> (порог ${DISK_THRESHOLD}%)` }];
  }
  return [];
}

function checkLogErrors() {
  const problems = [];
  const cutoff = Date.now() - LOG_WINDOW_MS;

  for (const [file, label] of [
    [BOT_ERROR_LOG, "vpn-bot"],
    [API_ERROR_LOG, "vpn-api"],
  ]) {
    try {
      if (!fs.existsSync(file)) continue;
      const content = fs.readFileSync(file, "utf8");
      // Строки логов бота начинаются с ISO-даты: 2026-12-29T04:11:11:
      const lines = content.split("\n");
      let recent = 0;
      let lastLine = "";
      for (const line of lines) {
        const m = line.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})/);
        if (!m) continue;
        const t = Date.parse(m[1]);
        if (Number.isNaN(t) || t < cutoff) continue;
        recent++;
        lastLine = line.slice(0, 160);
      }
      if (recent > 0) {
        problems.push({
          id: `log-errors-${label}`,
          text: `🟠 В логе <b>${label}</b> за 5 мин: <b>${recent}</b> ошибок.\n<code>${lastLine}</code>`,
        });
      }
    } catch (e) {
      console.error(`[DIAG] Ошибка чтения ${file}:`, e.message);
    }
  }
  return problems;
}

// ---------------------------------------------------------------------------
// Главный цикл
// ---------------------------------------------------------------------------

function main() {
  // Диагностика выключена — выходим молча
  const state = readJSON(STATE_FILE, { enabled: false });
  if (!state.enabled) {
    process.exit(0);
  }

  const problems = [
    ...checkPM2(),
    ...checkXray(),
    ...checkDisk(),
    ...checkLogErrors(),
  ];

  const active = readJSON(ACTIVE_FILE, {}); // { id: firstSeenAt }
  const now = new Date().toISOString();

  const problemIds = new Set(problems.map((p) => p.id));
  const newProblems = problems.filter((p) => !active[p.id]);
  const recovered = Object.keys(active).filter((id) => !problemIds.has(id));

  if (newProblems.length > 0) {
    const text = `🚨 <b>VPN: обнаружена проблема</b>\n\n${newProblems.map((p) => p.text).join("\n")}`;
    appendAlert(`PROBLEM ${newProblems.map((p) => p.id).join(", ")}`);
    sendToAdmin(text);
    for (const p of newProblems) active[p.id] = now;
  }

  if (recovered.length > 0) {
    const text = `✅ <b>VPN: проблема устранена</b>\n\n${recovered.map((id) => `• <code>${id}</code>`).join("\n")}`;
    appendAlert(`RECOVERED ${recovered.join(", ")}`);
    sendToAdmin(text);
    for (const id of recovered) delete active[id];
  }

  writeJSON(ACTIVE_FILE, active);

  if (newProblems.length === 0 && recovered.length === 0) {
    console.log(`[${now}] OK — проблем нет (активных: ${Object.keys(active).length})`);
  }
}

main();
