"use strict";

/**
 * Normalize assistant or notification text so neural TTS (Kokoro) and e-paper/glasses surfaces
 * never speak raw markdown, URLs, code blocks, or telemetry arrows.
 */
function normalizeForSpeech(rawText) {
  let s = String(rawText ?? "").replace(/\r\n?/g, "\n");
  if (!s.trim()) return "";

  // Strip internal meta markers and any fenced or dangling code blocks
  s = s.replace(/<<<META>>>[\s\S]*?(?:<<<END_META>>>|$)/gi, " ");
  s = s.replace(/<<<INCOMPLETE>>>/gi, " ");
  s = s.replace(/```[\s\S]*?```/g, " ");
  s = s.replace(/```[\s\S]*$/g, " ");

  // Convert markdown links [label](url) -> label BEFORE replacing bare URLs
  s = s.replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1");
  s = s.replace(/https?:\/\/[^\s)]+/gi, "that link");

  // Strip markdown formatting while preserving snake_case identifiers
  s = s.replace(/`([^`]*)`/g, "$1").replace(/`/g, "");
  s = s.replace(/^\s{0,3}#{1,6}\s+/gm, "");
  s = s.replace(/~~([\s\S]*?)~~/g, "$1");
  s = s.replace(/\*\*([\s\S]*?)\*\*/g, "$1");
  s = s.replace(/__([\s\S]*?)__/g, "$1");
  s = s.replace(/(^|\s)\*([^\s*][^*]*?)\*(?=\s|$|[.,!?;:])/g, "$1$2");
  s = s.replace(/(^|\s)_([^\s_][^_]*?)_(?=\s|$|[.,!?;:])/g, "$1$2");
  s = s.replace(/^\s*[-*•]\s+/gm, "");

  // Replace terse telemetry symbols and common thermal units
  s = s.replace(/\s*(?:->|→)\s*/g, " to ");
  s = s.replace(/\b(\d+)\s*°?\s*F\b/g, "$1 degrees");
  s = s.replace(/\b(\d+)\s*°\s*C\b/g, "$1 degrees Celsius");

  s = s.replace(/\r?\n+/g, " ");
  s = s.replace(/\s+/g, " ").trim();
  return s;
}

function truncateAtSentence(text, maxChars = 500) {
  const clean = String(text || "").trim();
  const limit = Number(maxChars) || 0;
  if (!limit || limit <= 0 || clean.length <= limit) return clean;
  const slice = clean.slice(0, limit);
  const lastEnd = Math.max(slice.lastIndexOf(". "), slice.lastIndexOf("! "), slice.lastIndexOf("? "));
  if (lastEnd >= Math.floor(limit * 0.45)) {
    return slice.slice(0, lastEnd + 1).trim();
  }
  const lastSpace = slice.lastIndexOf(" ");
  if (lastSpace >= Math.floor(limit * 0.5)) {
    return `${slice.slice(0, lastSpace).replace(/[,:;—-]+$/, "").trim()}.`;
  }
  return slice.trim();
}

module.exports = {
  normalizeForSpeech,
  truncateAtSentence,
};
