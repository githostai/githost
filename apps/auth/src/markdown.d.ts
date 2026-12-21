// The role files a program's start writes (roles/) import as their text, by the same Text rule as the
// migrations' SQL (config/wrangler-config.ts).
declare module "*.md" {
  const text: string;
  export default text;
}
