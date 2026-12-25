// Local AI Desktop: compatibility for the XML tool schema in the embedded chaty2k template.
const xmlTagCheck = "ch.isalnum() or ch in '_.-'";
const asciiAlphanumeric = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

export function compatibleChatTemplate(template: string | undefined): string | undefined {
  if (!template?.includes('macro xml_tag_ok(k)') || !template.includes(xmlTagCheck)) {
    return undefined;
  }

  // Use Python's method where available. In llama.cpp Jinja, other characters
  // take the template's existing escaped <entry name="..."> path.
  return template.replace(
    xmlTagCheck,
    `(ch.isalnum() if ch.isalnum is defined else ch in '${asciiAlphanumeric}') or ch in '_.-'`
  );
}
