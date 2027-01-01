# The bash 3.2 the bash32 CI job runs the shell smoke under (macOS still ships
# 3.2 as /bin/bash). Pinned by digest: a tag is mutable. It lives in a
# Dockerfile, not in the workflow's `docker run` line, so Dependabot's docker
# ecosystem can see it and bump the digest (held to 3.2 in dependabot.yml).
FROM bash:3.2.57@sha256:cf0cad9724a4ef6abc3a94e83bb3b7622770ed3063f4a4827339c0ab62d2b643
