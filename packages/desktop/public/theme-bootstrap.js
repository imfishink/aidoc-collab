// Electron 的主进程在创建窗口前选好主题，浏览器预览使用本地偏好。
if (window.aidoc) {
  document.documentElement.dataset.theme = matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
} else {
  try {
    if (localStorage.getItem("aidoc.theme") === "light") document.documentElement.dataset.theme = "light";
  } catch (error) {
    console.warn("无法读取浏览器主题偏好", error);
  }
}
