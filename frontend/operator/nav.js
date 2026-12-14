// Sidebar navigation: shows one page at a time. All controls stay in the page,
// so operator.js keeps working unchanged.
(function () {
  const items = document.querySelectorAll(".nav-item");
  const views = document.querySelectorAll(".view");
  const title = document.getElementById("viewTitle");
  function show(name) {
    items.forEach((b) => b.classList.toggle("active", b.dataset.view === name));
    views.forEach((v) => v.classList.toggle("active", v.dataset.view === name));
    const btn = [...items].find((b) => b.dataset.view === name);
    if (btn) title.textContent = btn.textContent.trim();
    try { localStorage.setItem("op-view", name); } catch (_) {}
  }
  items.forEach((b) => b.addEventListener("click", () => show(b.dataset.view)));
  let start = "scan";
  try { start = localStorage.getItem("op-view") || "scan"; } catch (_) {}
  show(start);
})();
