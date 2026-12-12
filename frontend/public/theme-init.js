(function () {
  try {
    var stored = null;
    try {
      stored = localStorage.getItem("vala-theme");
    } catch (error) {
      stored = null;
    }
    var mode = stored === "light" || stored === "dark" || stored === "system"
      ? stored
      : "system";
    var theme = mode;
    if (mode === "system") {
      var query = window.matchMedia
        ? window.matchMedia("(prefers-color-scheme: dark)")
        : null;
      theme = query && query.matches ? "dark" : "light";
    }
    var root = document.documentElement;
    root.dataset.theme = theme;
    root.style.colorScheme = theme;
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", theme === "dark" ? "#171512" : "#faf6ef");
  } catch (error) {
    // A failed theme bootstrap leaves the light defaults in place.
  }
})();
