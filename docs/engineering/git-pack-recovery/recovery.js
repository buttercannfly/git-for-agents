const chart = document.querySelector(".crash");
const buttons = chart.querySelectorAll("[data-phase]");
const messages = {
  initial: ["34 inline packs", "Empty",
    "The uploader is paused before the PUT. SQLite still holds every pack, and the sweep finds nothing to delete."],
  uploaded: ["34 inline packs", "1 pack · 33 commits",
    "The PUT succeeded, but SQLite still points to the original packs. The sweep deletes the uploaded copy."],
  committed: ["1 inline pack", "1 pack · 33 commits",
    "The index now references the uploaded pack. The sweep keeps it. Commit 34 is still in SQLite."],
};
function select(point) {
  chart.dataset.point = point;
  for (const button of buttons) {
    button.setAttribute("aria-pressed", String(point === button.dataset.phase));
  }
  const [db, bucket, result] = messages[point];
  chart.querySelector("#inside").textContent = db;
  chart.querySelector("#outside").textContent = bucket;
  chart.querySelector("#takeaway").textContent = result;
}
for (const button of buttons) button.addEventListener("click", () => select(button.dataset.phase));
select(chart.dataset.point);
chart.querySelector(".select-point").hidden = false;

if (navigator.clipboard?.writeText) {
  const button = document.createElement("button");
  button.textContent = "Copy";
  button.setAttribute("aria-live", "polite");
  document.querySelector(".terminal-top").append(button);
  button.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(document.querySelector(".codebox code").textContent);
      button.textContent = "Copied";
    } catch {
      button.textContent = "Select and copy";
    }
    setTimeout(() => { button.textContent = "Copy"; }, 2000);
  });
}
