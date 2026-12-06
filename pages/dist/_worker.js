// The site at frames-productions.pages.dev: every request is handed to the
// video-vault Worker (same videos, codes, views and admin password).
export default {
  fetch(request, env) {
    return env.SITE.fetch(request);
  },
};
