// Keep the Facebook Login dialog, code exchange and Graph calls on the same release.
// Meta's version calendar: https://developers.facebook.com/docs/graph-api/changelog/versions/
export const META_GRAPH_VERSION = 'v24.0';
export const FACEBOOK_GRAPH = `https://graph.facebook.com/${META_GRAPH_VERSION}`;
export const FACEBOOK_LOGIN = `https://www.facebook.com/${META_GRAPH_VERSION}/dialog/oauth`;
