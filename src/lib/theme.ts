/** Follow the system light/dark preference (shadcn themes key off the .dark class). */
export function followSystemTheme(): void {
  const mq = matchMedia("(prefers-color-scheme: dark)");
  const apply = () => document.documentElement.classList.toggle("dark", mq.matches);
  apply();
  mq.addEventListener("change", apply);
}
