/**
 * Drive transcripts. Checked against the Drive API v3 reference on 2026-10-17:
 * the files resource exposes only videoMediaMetadata (width, height,
 * durationMillis) for videos. There is no transcript, caption or subtitle
 * field or endpoint, and no export for the Drive player's transcript panel.
 * The UI therefore shows this limitation and omits the Copy transcript button.
 */
export const transcriptCapability = {
  supported: false,
  checkedAt: '2026-10-17',
  source: 'https://developers.google.com/workspace/drive/api/reference/rest/v3/files',
  reason: 'The Google Drive API does not expose video transcripts, so ClientCast cannot fetch them. Transcripts are only visible inside the Drive video player.',
};
