/**
 * The page a write route answers when the runtime refused the write: what was
 * refused, why, and the way back. Plain HTML, so a browser without scripts can
 * show it. Every refusal changed nothing.
 */
export function refusal(
  status: number,
  title: string,
  message: string,
  back: {
    href: string;
    /** The link's text. */
    label: string;
    /** What to do there, right after the link. */
    then: string;
  },
): Response {
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${escape(title)}</title>
<style>body{font-family:system-ui,sans-serif;max-width:40rem;margin:3rem auto;padding:0 1rem;line-height:1.5}</style>
</head><body><main role="alert">
<h1>${escape(title)}</h1>
<p>${escape(message)}</p>
<p>Nothing was changed. <a href="${escape(back.href)}">${escape(back.label)}</a>${escape(back.then)}</p>
</main></body></html>`;
  return new Response(html, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function escape(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}
