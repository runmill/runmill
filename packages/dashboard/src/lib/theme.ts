const THEME_STORAGE = "runmill:theme";

export function isDark(): boolean {
  return document.documentElement.classList.contains("dark");
}

export function toggleTheme(): boolean {
  const next = !isDark();
  // Suppress CSS transitions while switching themes.
  document.documentElement.classList.add("no-transitions");
  document.documentElement.classList.toggle("dark", next);
  localStorage.setItem(THEME_STORAGE, next ? "dark" : "light");
  requestAnimationFrame(() => document.documentElement.classList.remove("no-transitions"));
  return next;
}
