# Multi-stage Dockerfile for ihub-harness (3 Go backend services + 2 Web frontends).
# Build context must be the repository root because Go services replace ../shared/go.
#
# Usage:
#   docker build --target gateway        -t ihub-gateway .
#   docker build --target streamer       -t ihub-streamer .
#   docker build --target dialog-manager -t ihub-dialog-manager .
#   docker build --target chat-web       -t ihub-chat-web .
#   docker build --target admin-web      -t ihub-admin-web .

# ---------- Go Builder ----------
FROM golang:1.26-alpine AS go-builder
WORKDIR /src

# Copy shared module first for better layer caching
COPY shared/go ./shared/go

# ---------- Gateway ----------
FROM go-builder AS gateway-builder
COPY gateway/go.mod gateway/go.sum ./gateway/
WORKDIR /src/gateway
RUN go mod download
COPY gateway ./
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/gateway ./cmd/gateway

FROM alpine:3.21 AS gateway
RUN apk add --no-cache ca-certificates tzdata
WORKDIR /app
COPY --from=gateway-builder /out/gateway /app/gateway
COPY gateway/configs /app/configs
EXPOSE 8101 8112
ENV APP_ENV=dev
ENTRYPOINT ["/app/gateway"]

# ---------- Streamer ----------
FROM go-builder AS streamer-builder
COPY streamer/go.mod streamer/go.sum ./streamer/
WORKDIR /src/streamer
RUN go mod download
COPY streamer ./
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/streamer ./cmd/streamer

FROM alpine:3.21 AS streamer
RUN apk add --no-cache ca-certificates tzdata
WORKDIR /app
COPY --from=streamer-builder /out/streamer /app/streamer
COPY streamer/configs /app/configs
EXPOSE 8102
ENV APP_ENV=dev
ENTRYPOINT ["/app/streamer"]

# ---------- DialogManager ----------
FROM go-builder AS dialog-manager-builder
COPY dialog-manager/go.mod dialog-manager/go.sum ./dialog-manager/
WORKDIR /src/dialog-manager
RUN go mod download
COPY dialog-manager ./
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/dialog-manager ./cmd/dialog-manager

FROM alpine:3.21 AS dialog-manager
RUN apk add --no-cache ca-certificates tzdata
WORKDIR /app
COPY --from=dialog-manager-builder /out/dialog-manager /app/dialog-manager
COPY dialog-manager/configs /app/configs
EXPOSE 8103
ENV APP_ENV=dev
ENTRYPOINT ["/app/dialog-manager"]

# ---------- chat-web ----------
FROM node:22-alpine AS chat-web-builder
WORKDIR /src
COPY chat-web/package.json chat-web/package-lock.json ./
RUN npm ci
COPY chat-web ./
RUN npm run build

FROM nginx:1.27-alpine AS chat-web
COPY deploy/nginx.chat-web.conf /etc/nginx/conf.d/default.conf
COPY --from=chat-web-builder /src/dist /usr/share/nginx/html
EXPOSE 80

# ---------- admin-web ----------
FROM node:22-alpine AS admin-web-builder
WORKDIR /src
COPY admin-web/package.json admin-web/package-lock.json ./
RUN npm ci
COPY admin-web ./
RUN npm run build

FROM nginx:1.27-alpine AS admin-web
COPY deploy/nginx.admin-web.conf /etc/nginx/conf.d/default.conf
COPY --from=admin-web-builder /src/dist /usr/share/nginx/html
EXPOSE 80
