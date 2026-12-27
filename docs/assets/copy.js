if (navigator.clipboard?.writeText) {
  const button = document.createElement("button");
  const zh = document.documentElement.lang === "zh-CN";
  button.textContent = zh ? "复制" : "Copy";
  button.setAttribute("aria-live", "polite");
  const box = document.querySelector(".codebox");
  box.querySelector(".terminal-top").append(button);
  button.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(box.querySelector("code").textContent);
      button.textContent = zh ? "已复制" : "Copied";
    } catch {
      button.textContent = zh ? "请手动复制" : "Select and copy";
    }
    setTimeout(() => { button.textContent = zh ? "复制" : "Copy"; }, 2500);
  });
}
