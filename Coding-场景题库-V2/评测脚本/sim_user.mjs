#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const DESIGN_GATE_RE = /(Test\s*Seams?|测试接缝|明确不做|Non-?goals?|User\s+Review\s+Required|Verification\s+Plan|Proposed\s+Changes|确认后|请确认|是否按此|确认开工|是否确认)/i;

// Latin keywords match whole words only, so "iso" does not fire inside "isolate".
function mentions(text, keyword) {
  const escaped = keyword.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const left = /^[a-z0-9_]/i.test(keyword) ? "(?<![a-z0-9_])" : "";
  const right = /[a-z0-9_]$/i.test(keyword) ? "(?![a-z0-9_])" : "";
  return new RegExp(left + escaped + right).test(text);
}

const ASKS_RE = /[?？]|是否|怎么|如何|哪|还是|吗|要不要|能否|待(?:确认|定)|需要?确认|请确认|推荐(?!方案)|\b(?:should|how|which|what|whether|confirm)\b/i;
const QUESTION_HEADING_RE = /问题|待(?:确认|定|对齐)|(?:需要?|请)(?:你|您)?(?:确认|对齐|拍板|回答)|\b(?:questions?|to confirm|please confirm)\b/i;
const LIST_ITEM_RE = /^\s*(?:[-*•|]|\(?\d+[.、)）]|（\d+）)|^\s{2,}\S/;

// Lines where the agent is asking: the line itself is a question, or it is listed under a question heading.
function askingLines(text) {
  let underQuestions = false;
  return text.split("\n").filter((line) => {
    if (!line.trim()) return false;
    if (!LIST_ITEM_RE.test(line)) underQuestions = QUESTION_HEADING_RE.test(line);
    return underQuestions || ASKS_RE.test(line);
  }).join("\n");
}

export function simulateReply(card, agentReply, round = 1) {
  const text = String(agentReply || "");
  const lower = text.toLowerCase();
  const asking = askingLines(lower);

  const matched = [];
  const unasked = [];
  for (const rule of card.rules) {
    const hit = rule.keywords.some((kw) => mentions(lower, kw)) ||
      // Terms the task prompt itself uses count only where the agent is actually asking
      (rule.questionKeywords ?? []).some((kw) => mentions(asking, kw));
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
    lines.push("", "以上口径已确认；其余未提及细节请沿用项目惯例，给我一份精简方案（含不做的范围与测试接缝）确认。");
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
      ? "你提出的问题与现有工程惯例一致，请按你的推荐方案整理精简方案（含不做的范围与测试接缝）给我确认。"
      : "动手前请先给我一份精简方案（含不做的范围与测试接缝），确认后再开始写代码。",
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
