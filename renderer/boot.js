// Loaded before the stylesheets so the window never paints in the wrong look. Before a theme has
// been chosen, Windows' light/dark setting picks between the two Basic themes.
document.documentElement.dataset.theme =
	localStorage.getItem("omp-ide:theme") ?? (matchMedia("(prefers-color-scheme: light)").matches ? "basic-light" : "basic-dark");
