// One tiny pack per push. Show settled state after the first automatic flush.
const slider = document.querySelector("#pack-count");
const presets = document.querySelectorAll("[data-pos]");
function showPlacement() {
  const pushes = Number(slider.value);
  const uploaded = pushes >= 33 ? 33 : 0;
  const inline = pushes - uploaded;
  document.querySelector(".strip").style.gridTemplateColumns =
    `${uploaded}fr ${inline}fr ${42 - pushes}fr`;
  document.querySelector("#current").textContent = `${pushes} of 42`;
  document.querySelector("#external").textContent = uploaded ? "33 packs → 1 PUT" : "0 PUTs";
  document.querySelector("#held").textContent = `${inline} in SQLite`;
  slider.setAttribute("aria-valuetext",
    `Push ${pushes}. ${uploaded} packs uploaded. ${inline} in SQLite.`);
  for (const button of presets) {
    button.setAttribute("aria-pressed", String(button.dataset.pos === slider.value));
  }
}
for (const button of presets) {
  button.addEventListener("click", () => {
    slider.value = button.dataset.pos;
    showPlacement();
  });
}
slider.addEventListener("input", showPlacement);
showPlacement();
document.querySelector(".controls").hidden = false;

if (navigator.clipboard?.writeText) {
  for (const box of document.querySelectorAll(".codebox")) {
    const button = document.createElement("button");
    button.textContent = "Copy";
    button.setAttribute("aria-live", "polite");
    button.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(box.querySelector("code").textContent);
        button.textContent = "Copied";
      } catch {
        button.textContent = "Select and copy";
      }
      setTimeout(() => { button.textContent = "Copy"; }, 2000);
    });
    box.querySelector(".terminal-top").append(button);
  }
}
