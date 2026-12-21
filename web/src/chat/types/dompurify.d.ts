declare module 'dompurify' {
  interface SanitizeOptions {
    ALLOWED_TAGS: string[];
    ALLOWED_ATTR: string[];
    ALLOW_DATA_ATTR: boolean;
  }
  const DOMPurify: { sanitize(html: string, options: SanitizeOptions): string };
  export default DOMPurify;
}
