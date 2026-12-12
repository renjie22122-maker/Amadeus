/** Filename hints route older cards to the byte-validated media endpoints. */
export function attachmentKind(file: { mime: string; name: string }) {
  const mime = file.mime || '';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  if (/^image\/(png|jpeg|webp|gif)$/.test(mime)) return 'image';
  if (/\.(mp4|m4v|mov|webm|ogv)$/i.test(file.name)) return 'video';
  if (/\.(mp3|m4a|m4b|wav|flac|oga|ogg|opus)$/i.test(file.name)) return 'audio';
  if (/\.(png|jpe?g|webp|gif)$/i.test(file.name)) return 'image';
  return 'document';
}
