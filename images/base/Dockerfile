# Base workspace image: code-server, locked-down defaults, no challenge content.
# Challenge images build FROM this one (see images/challenge-sample).
ARG CODE_SERVER_VERSION=4.150.0
FROM codercom/code-server:${CODE_SERVER_VERSION}

USER root

# The upstream image gives the coder user passwordless sudo. Learners run
# untrusted code, so remove it: the workspace user must not become root.
# (Purging the sudo package fails on Debian trixie, so drop the rule and
# strip the setuid bit instead.)
RUN rm -f /etc/sudoers.d/nopasswd \
 && chmod u-s /usr/bin/sudo

COPY --chown=coder:coder settings.json /home/coder/.local/share/code-server/User/settings.json
RUN mkdir -p /home/coder/project && chown coder:coder /home/coder/project

USER coder
WORKDIR /home/coder/project
EXPOSE 8080

# Auth is off on purpose: the task is only reachable from the session router,
# which enforces access. Never expose this port directly.
# --idle-timeout-seconds is a backstop: if code-server sees no activity it
# exits, the container ends and Fargate stops the task (the reaper normally
# stops it first).
ENTRYPOINT ["dumb-init", "code-server"]
CMD ["--bind-addr", "0.0.0.0:8080", \
     "--auth", "none", \
     "--disable-telemetry", \
     "--disable-update-check", \
     "--disable-workspace-trust", \
     "--disable-getting-started-override", \
     "--disable-proxy", \
     "--idle-timeout-seconds", "1800", \
     "/home/coder/project"]
