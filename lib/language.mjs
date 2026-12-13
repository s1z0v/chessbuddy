// Localize instructions only, before appending untrusted dialogue and board data.
export function instructionsFor(template, language) {
  const locale = language === 'en' ? 'en' : 'ru';
  return template.split('\n').flatMap(line => {
    const tag = /^@(ru|en) /.exec(line);
    if (!tag) return [line];
    return tag[1] === locale ? [line.slice(tag[0].length)] : [];
  }).join('\n');
}
