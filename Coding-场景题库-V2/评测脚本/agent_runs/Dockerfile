# Candidate-agent sandbox: bank runtimes (python + fastify deps) plus pinned pi and omp.
# Build context must contain `omp` (release binary omp-linux-<arch>, v19.9.1).
FROM coding-cases:b4 AS jsdeps
FROM coding-cases:py
USER root
COPY --from=jsdeps /node_modules /node_modules
ENV NPM_CONFIG_OFFLINE=false
RUN npm install -g --ignore-scripts --no-fund --no-audit @earendil-works/pi-coding-agent@1.12.0
ENV NPM_CONFIG_OFFLINE=true
COPY omp /usr/local/bin/omp
RUN mkdir -p /task /home/agent && chown node:node /task /home/agent
ENV HOME=/home/agent PYTHONPATH=/task/workspace/src:/task/workspace
WORKDIR /task
USER node
