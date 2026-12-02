'use strict';
// SELF-TALK: text in which the assistant describes its own work instead of answering ("I sent you the answer in the project chat", "the reply went out with an automatic
// contact block", "run-summary", "mesimot apply"). The owner never sees run internals: such a text is not posted as a chat message (the runner's fallback) and an agent's
// chat message made of it is refused (lib/chat.js). Kept narrow: words about the run itself, not ordinary answers that mention the chat.
const PATTERNS = [
  /שלחתי\s+(?:לך\s+)?(?:את\s+)?(?:ה)?תשובה\s+(?:כבר\s+)?ב(?:צ['׳]?אט|שיחה)/u,
  /(?:ה)?תשובה\s+(?:שלי\s+)?(?:כבר\s+)?(?:נשלחה|נמצאת|מופיעה)\s+ב(?:צ['׳]?אט|שיחה)/u,
  /(?:ה)?תשובה\s+ב(?:צ['׳]?אט|שיחה)(?:\s+של\s+(?:ה)?פרויקט)?\s+(?:כבר\s+)?נשלחה/u,
  /בלוק\s+["“״]?(?:📇\s*)?פרטי\s+(?:ה)?קשר["”״]?\s+(?:ה)?אוטומטי|בלוק\s+(?:ה)?(?:קשר|פרטי)\s+(?:ה)?אוטומטי/u,
  /\brun-summary\b|\bmesimot\s+(?:apply|chat\s+send|run-summary|ask|show|search)\b/u,
  /(?:validation\s+gate|שער\s+(?:ה)?אימות|סבב\s+(?:ה)?(?:בדיקה|אימות)\s+של\s+(?:ה)?קוד)/iu,
  /я\s+(?:уже\s+)?(?:отправил|написал)\s+(?:тебе\s+)?ответ\s+в\s+чат/iu,
];
function selfTalk(text) {
  const t = String(text || '');
  for (const re of PATTERNS) { const m = re.exec(t); if (m) return m[0]; }
  return null;
}
module.exports = { selfTalk, PATTERNS };
