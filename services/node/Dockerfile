FROM golang:1.23-alpine AS builder
WORKDIR /src
COPY go.mod ./
COPY cmd ./cmd
COPY internal ./internal
ARG VERSION=dev
ARG COMMIT=unknown
ARG BUILD_TIME=unknown
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath \
    -ldflags="-s -w -X github.com/p2p-media/node/internal/config.Version=${VERSION} -X github.com/p2p-media/node/internal/config.Commit=${COMMIT} -X github.com/p2p-media/node/internal/config.BuildTime=${BUILD_TIME}" \
    -o /out/p2p-node ./cmd/node

FROM alpine:3.21
RUN apk add --no-cache ffmpeg ca-certificates tzdata
WORKDIR /app
COPY --from=builder /out/p2p-node /usr/local/bin/p2p-node
VOLUME ["/app/data"]
EXPOSE 8080 1935 9000/udp
ENTRYPOINT ["p2p-node"]
