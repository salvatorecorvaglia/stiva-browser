const descriptions = {
  workspace: "Project assets bucket showing folders and files",
  overview: "Project assets bucket in dark mode",
  servers: "Manage servers dialog with S3 connection settings",
};
const buttons = document.querySelectorAll("[data-view]");
const preview = document.querySelector(".frame img");
for (const view of Object.keys(descriptions)) {
  const image = new Image();
  image.src = `../images/${view}.png`;
}
for (const button of buttons) {
  button.addEventListener("click", () => {
    const view = button.dataset.view;
    preview.src = `../images/${view}.png`;
    preview.alt = descriptions[view];
    preview.parentElement.href = preview.src;
    for (const item of buttons) item.setAttribute("aria-pressed", String(item === button));
  });
}
