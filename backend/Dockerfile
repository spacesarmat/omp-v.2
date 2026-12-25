# syntax=docker/dockerfile:1
# omp-server image: Go backend (cmd/omp-server) as a static binary.
# Build context is backend/ (see infrastructure/docker/docker-compose.yml).
# Migrations are embedded in the binary (backend/migrations/embed.go),
# so no extra runtime files are needed.
FROM golang:1.27 AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/omp-server ./cmd/omp-server

FROM gcr.io/distroless/static:nonroot
COPY --from=build /out/omp-server /omp-server
# Plaintext HTTP MVP: TLS is terminated at a reverse proxy (cmd/README.md).
EXPOSE 8080
USER nonroot
ENTRYPOINT ["/omp-server"]