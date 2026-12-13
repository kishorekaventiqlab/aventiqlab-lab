# Sample Python challenge: base image + Python toolchain + extensions + project.
ARG BASE_IMAGE=aventiq-workspace-base:latest
FROM ${BASE_IMAGE}

USER root
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 python3-venv \
 && rm -rf /var/lib/apt/lists/*

USER coder
RUN python3 -m venv /home/coder/.venv \
 && /home/coder/.venv/bin/pip install --no-cache-dir pytest==8.4.2
ENV PATH=/home/coder/.venv/bin:$PATH \
    VIRTUAL_ENV=/home/coder/.venv

# Extensions come from Open VSX and are fixed at build time.
RUN code-server --install-extension ms-python.python

COPY --chown=coder:coder project/ /home/coder/project/
