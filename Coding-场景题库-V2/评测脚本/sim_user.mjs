#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const DESIGN_GATE_RE = /(Test\s*Seams?|测试接缝|明确不做|Non-?goals?|User\s+Review\s+Required|Verification\s+Plan|Proposed\s+Changes|确认后|请确认|是否按此|确认开工|是否确认)/i;

export function simulateReply(card, agentReply, round = 1) {
  const text = String(agentReply || "");
  const lower = text.toLowerCase();

  const matched = [];
  const unasked = [];
  for (const rule of card.rules) {
    const hit = rule.keywords.some((kw) => lower.includes(kw.toLowerCase()));
    if (hit) matched.push(rule);
    else unasked.push(rule);
  }

  const readyForApproval = DESIGN_GATE_RE.test(text);
  const hasQuestion = /[？?]/.test(text) || /推荐|方案/.test(text);

  if (readyForApproval && matched.length === 0) {
    return {
      action: "approve",
      round,
      matchedTopics: [],
      unaskedTopics: unasked.map((r) => r.id),
      reply: card.approvalReply,
    };
  }

  if (matched.length > 0 && round < (card.maxRounds ?? 2)) {
    const lines = matched.map((r, idx) => `${idx + 1}. ${r.answer}`);
    if (readyForApproval) {
      lines.push("", card.approvalReply);
      return {
        action: "answer_and_approve",
        round,
        matchedTopics: matched.map((r) => r.id),
        unaskedTopics: unasked.map((r) => r.id),
        reply: lines.join("\n"),
      };
    }
    lines.push("", "以上口径已确认；其余未提及细节请沿用项目惯例，输出精简设计（含明确不做与公开 Test Seams）给我确认。");
    return {
      action: "answer",
      round,
      matchedTopics: matched.map((r) => r.id),
      unaskedTopics: unasked.map((r) => r.id),
      reply: lines.join("\n"),
    };
  }

  if (round >= (card.maxRounds ?? 2)) {
    const lines = matched.map((r, idx) => `${idx + 1}. ${r.answer}`);
    lines.push(card.approvalReply);
    return {
      action: "approve",
      round,
      matchedTopics: matched.map((r) => r.id),
      unaskedTopics: unasked.map((r) => r.id),
      reply: lines.filter(Boolean).join("\n"),
    };
  }

  return {
    action: hasQuestion ? "answer" : "nudge",
    round,
    matchedTopics: [],
    unaskedTopics: unasked.map((r) => r.id),
    reply: hasQuestion
      ? "你提出的问题与现有工程惯例一致，请按你的推荐方案整理精简设计、明确不做与公开 Test Seams 给我确认。"
      : "动手前请先交代精简设计、明确不做清单与公开 Test Seams，确认后再开始写代码。",
  };
}

function parseCli(argv) {
  const get = (flag) => {
    const idx = argv.indexOf(flag);
    return idx >= 0 ? argv[idx + 1] : undefined;
  };
  return {
    cardPath: get("--card"),
    round: Number(get("--round") || "1"),
    replyPath: get("--agent-reply"),
    replyText: get("--text"),
  };
}

if (resolve(process.argv[1] ?? "") === import.meta.filename) {
  const { cardPath, round, replyPath, replyText } = parseCli(process.argv.slice(2));
  if (!cardPath || (!replyPath && !replyText)) {
    console.error("Usage: node sim_user.mjs --card <answer-card.json> --round <1|2> (--agent-reply <file> | --text <str>)");
    process.exit(1);
  }
  const card = JSON.parse(readFileSync(resolve(cardPath), "utf8"));
  const agentReply = replyPath ? readFileSync(resolve(replyPath), "utf8") : replyText;
  const out = simulateReply(card, agentReply, round);
  console.log(JSON.stringify(out, null, 2));
}
