// Files imported as text (`with { type: "text" }`), embedded by Bun at build time.
declare module "*.md" {
  const text: string;
  export default text;
}
