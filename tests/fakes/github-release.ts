export function githubReleaseResponse(version: string): Response {
  return new Response(
    JSON.stringify({
      tag_name: `v${version}`,
      assets: [
        {
          name: "telegram-harness-cli.tar.gz",
          digest: `sha256:${"a".repeat(64)}`,
        },
      ],
    }),
  );
}
