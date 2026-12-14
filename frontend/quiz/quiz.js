/*
 * frontend/quiz/quiz.js
 *
 * What it does:
 *   Phone quiz for visitors (nickname only, no personal details).
 *     - Gets a random round from GET /api/quiz/questions
 *       ({questions, seconds_per_question, win_score}).
 *     - One question at a time with a countdown. Tapping an answer locks it in
 *       and moves on; running out of time counts as wrong (sent as -1).
 *     - After the last question, posts {nickname, answers, question_ids} to
 *       /api/quiz/submit and shows the score, explanations and whether the
 *       player has earned the right to order a print (prints are still paid).
 *     - Live leaderboard over WebSocket.
 */

const $ = (id) => document.getElementById(id);
const LETTERS = ["A", "B", "C", "D", "E"];

let questions = [];
let answers = [];
let secondsPer = 20;
let qIndex = 0;
let deadline = 0;
let timerId = null;
let locked = false;

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function show(screen) {
  ["introSection", "playSection", "resultSection"].forEach((id) => $(id).classList.toggle("hidden", id !== screen));
  $("boardSection").classList.toggle("hidden", screen === "playSection");
  window.scrollTo({ top: 0 });
}

function showError(msg) {
  const el = $("formError");
  el.textContent = msg || "";
  el.classList.toggle("hidden", !msg);
}

// ---------------------------------------------------------------- start
async function loadRound() {
  $("startBtn").disabled = true;
  try {
    const resp = await fetch("/api/quiz/questions");
    const data = await resp.json();
    questions = data.questions || [];
    secondsPer = Number(data.seconds_per_question) || 20;
    $("ruleCount").textContent = String(questions.length);
    $("ruleSecs").textContent = `${secondsPer}s`;
    showError("");
  } catch (_) {
    questions = [];
    showError("Can’t reach the scanner. Check you’re on the Scanner3D Wi-Fi, then reload.");
  }
  updateStart();
}

function updateStart() {
  $("startBtn").disabled = !($("nicknameInput").value.trim() && questions.length);
}

function startQuiz() {
  if (!$("nicknameInput").value.trim()) { showError("Add a nickname first."); return; }
  answers = new Array(questions.length).fill(null);
  qIndex = 0;
  show("playSection");
  renderQuestion();
}

// ---------------------------------------------------------------- play
function renderQuestion() {
  const q = questions[qIndex];
  locked = false;
  $("timesUp").classList.add("hidden");
  $("qCount").textContent = `Question ${qIndex + 1} of ${questions.length}`;
  $("qProgress").innerHTML = questions
    .map((_, i) => `<span class="${i < qIndex ? "done" : i === qIndex ? "now" : ""}"></span>`)
    .join("");
  $("questionBox").innerHTML = `
    <div class="q-title">${escapeHtml(q.question)}</div>
    <div class="options-list">
      ${q.options
        .map(
          (opt, o) => `
        <button type="button" class="opt-btn" data-o="${o}">
          <span class="opt-letter">${LETTERS[o] || o + 1}</span>
          <span>${escapeHtml(opt)}</span>
        </button>`
        )
        .join("")}
    </div>`;
  $("questionBox").classList.remove("enter");
  void $("questionBox").offsetWidth;
  $("questionBox").classList.add("enter");
  startTimer();
}

function startTimer() {
  clearInterval(timerId);
  deadline = performance.now() + secondsPer * 1000;
  tick();
  timerId = setInterval(tick, 100);
}

function tick() {
  const left = Math.max(0, deadline - performance.now());
  const secs = Math.ceil(left / 1000);
  $("clockNum").textContent = String(secs);
  $("clock").classList.toggle("hurry", secs <= 5);
  $("timeFill").style.width = `${(left / (secondsPer * 1000)) * 100}%`;
  $("timeFill").classList.toggle("hurry", secs <= 5);
  if (left <= 0 && !locked) {
    locked = true;
    clearInterval(timerId);
    answers[qIndex] = -1;
    $("timesUp").classList.remove("hidden");
    document.querySelectorAll(".opt-btn").forEach((b) => (b.disabled = true));
    setTimeout(nextQuestion, 900);
  }
}

function choose(o) {
  if (locked) return;
  locked = true;
  clearInterval(timerId);
  answers[qIndex] = o;
  document.querySelectorAll(".opt-btn").forEach((b) => {
    b.classList.toggle("selected", Number(b.dataset.o) === o);
    b.disabled = true;
  });
  setTimeout(nextQuestion, 450);
}

function nextQuestion() {
  if (qIndex < questions.length - 1) {
    qIndex++;
    renderQuestion();
  } else {
    submitQuiz();
  }
}

// ---------------------------------------------------------------- submit
async function submitQuiz() {
  $("qCount").textContent = "Checking your answers…";
  $("questionBox").innerHTML = "";
  try {
    const resp = await fetch("/api/quiz/submit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        nickname: $("nicknameInput").value.trim(),
        answers: answers.map((a) => (a === null ? -1 : a)),
        question_ids: questions.map((q) => q.id),
      }),
    });
    const data = await resp.json();
    if (!resp.ok) throw new Error(data.detail || "Couldn't check your answers.");
    renderResult(data);
  } catch (err) {
    show("introSection");
    showError(`${err.message || "Couldn't check your answers."} Try again.`);
  }
}

function renderResult(data) {
  show("resultSection");
  $("scoreValue").textContent = `${data.score} / ${data.total}`;
  $("scoreNickname").textContent = `Played as ${data.nickname}`;

  const won = Boolean(data.free_print_winner); // = may order a print
  $("winnerBanner").classList.toggle("hidden", !won);
  $("tryNote").classList.toggle("hidden", won);
  if (won) {
    $("winnerSubtext").textContent = data.full_marks
      ? "Every answer right! Show this screen at the stand to book your print slot."
      : "Top score this hour! Show this screen at the stand to book your print slot.";
  }

  $("feedbackList").innerHTML = (data.feedback || [])
    .map((item, i) => {
      const q = questions[i] || {};
      const title = item.question || q.question || `Question ${i + 1}`;
      const rightText = item.correct_text || (q.options ? q.options[item.correct_index] : "");
      const tag = item.correct ? ["ok", "Right"] : item.timed_out ? ["late", "Out of time"] : ["bad", "Not quite"];
      return `
        <div class="fb-item ${tag[0]}">
          <div class="fb-head"><span>${escapeHtml(title)}</span><span class="fb-tag ${tag[0]}">${tag[1]}</span></div>
          ${!item.correct && rightText ? `<p class="fb-exp"><strong>Answer:</strong> ${escapeHtml(rightText)}</p>` : ""}
          <p class="fb-exp">${escapeHtml(item.explanation || "")}</p>
        </div>`;
    })
    .join("");

  if (data.leaderboard) renderLeaderboard(data.leaderboard);
}

// ---------------------------------------------------------------- leaderboard
function renderLeaderboard(rows) {
  const el = $("leaderboardList");
  if (!rows || !rows.length) {
    el.innerHTML = '<div class="loading">No scores yet. Yours could be first.</div>';
    return;
  }
  el.innerHTML = rows
    .slice(0, 10)
    .map(
      (r, i) => `
      <div class="lb-row ${r.free_print_winner ? "winner" : ""}">
        <span class="lb-rank">${i + 1}</span>
        <span class="lb-name">${escapeHtml(r.nickname)}${r.free_print_winner ? '<span class="win-pill">Print unlocked</span>' : ""}</span>
        <strong>${r.score}/${r.total}</strong>
      </div>`
    )
    .join("");
}

async function loadLeaderboard() {
  try {
    const resp = await fetch("/api/quiz/leaderboard");
    const data = await resp.json();
    renderLeaderboard(data.leaderboard || []);
  } catch (_) {}
}

function connectLeaderboardSocket() {
  try {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(`${proto}//${location.host}/ws`);
    ws.onclose = () => setTimeout(connectLeaderboardSocket, 2500);
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if ((msg.type === "state_snapshot" || msg.type === "quiz_leaderboard") && msg.leaderboard) {
        renderLeaderboard(msg.leaderboard);
      }
    };
  } catch (_) {}
}

// ---------------------------------------------------------------- wiring
$("nicknameInput").addEventListener("input", () => { showError(""); updateStart(); });
$("nicknameInput").addEventListener("keydown", (e) => { if (e.key === "Enter" && !$("startBtn").disabled) startQuiz(); });
$("startBtn").addEventListener("click", startQuiz);
$("questionBox").addEventListener("click", (e) => {
  const b = e.target.closest(".opt-btn");
  if (b) choose(Number(b.dataset.o));
});
$("retryBtn").addEventListener("click", () => {
  $("nicknameInput").value = "";
  show("introSection");
  loadRound(); // a fresh random round for the next player
});

loadRound();
loadLeaderboard();
connectLeaderboardSocket();
