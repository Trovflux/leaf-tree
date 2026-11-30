// Cleans the name and message a buyer types, because strangers will type anything.
// We do NOT try to filter swear words (people always find a way round a word list).
// We do remove links, because a link on a public page is the scam / spam risk, and anything invisible or sneaky.
const INVISIBLE = /[\u0000-\u001f\u007f-\u009f­​-‏‪-‮⁠-⁤⁦-⁩﻿]/g;
const TLDS = 'com|net|org|io|co|me|ly|xyz|app|dev|gg|tv|ru|cn|info|biz|shop|site|online|link|click|top|vip|store|live|fun|club|cc|to|us|uk|au|nz|ca|de|fr|es|it|in|ai|so|sh|gl|cl|ws|tk|ml|ga|cf';
const LINKS = [
  /\b(?:https?|ftp):\/\/\S*/gi,
  /\bwww\.\S*/gi,
  /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/gi,                                  // email addresses
  new RegExp(`\\b[\\w-]+(?:\\.[\\w-]+)*\\.(?:${TLDS})\\b(?:/\\S*)?`, 'gi'), // something.com, shop.co/xyz ...
  /\bt\.me\/\S*/gi, /\bdiscord\.gg\/\S*/gi, /\bbit\.ly\/\S*/gi,
];

export function clean(input, max) {
  let s = String(input ?? '');
  s = s.normalize('NFKC').replace(INVISIBLE, ' ');
  // dots written as " dot " or "(dot)" are a common trick for sneaking in a link
  s = s.replace(/\s*[\[(]\s*dot\s*[\])]\s*/gi, '.');
  for (const re of LINKS) s = s.replace(re, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  return Array.from(s).slice(0, max).join('').trim();   // cut by characters, not bytes, so emoji are not split
}

export const cleanName = (v) => clean(v, 24) || 'Anonymous';
export const cleanMessage = (v) => clean(v, 60);
export const isColor = (c) => typeof c === 'string' && /^#[0-9a-fA-F]{6}$/.test(c);
