FROM node:22-bookworm-slim

# 安装 Git（worktree 隔离）、Bash（Claude 原生调用）、CA 证书与 Python3（常用业务快捷脚本运行环境）
RUN apt-get update && apt-get install -y --no-install-recommends \
    bash \
    ca-certificates \
    curl \
    git \
    openssh-client \
    python3 \
  && rm -rf /var/lib/apt/lists/*

# 内置配套阶段技能与 JSON Schema 契约仓库，免去双仓手动挂载
RUN git clone --depth 1 https://github.com/AndsGo/pipeline-plugin.git /opt/pipeline-plugin

# 预装 Claude Code 与 Codex CLI（凭据与登录态通过宿主机卷或环境变量挂载，镜像本身不含任何密钥）
RUN npm install -g @anthropic-ai/claude-code @openai/codex

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json .env.example ./
COPY config ./config
COPY src ./src
COPY scripts ./scripts
COPY web ./web
COPY examples ./examples

ENV NODE_ENV=production \
    PIPELINE_PLUGIN_DIR=/opt/pipeline-plugin \
    PIPELINE_DATA_DIR=/app/data

EXPOSE 8377

CMD ["node", "--import", "tsx", "src/daemon.ts"]
