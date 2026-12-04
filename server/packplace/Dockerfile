# Координатор Packplace. Сборка без cgo (modernc.org/sqlite): образ — один статический бинарник.
FROM golang:1.26 AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
ARG VERSION=dev
RUN CGO_ENABLED=0 go build -trimpath -ldflags "-s -w -X main.version=${VERSION}" -o /out/packplace ./cmd/packplace

FROM gcr.io/distroless/static-debian12:nonroot
# Ключ подписи определений и (в локальном варианте) ключ шифрования лежат в
# PACKPLACE_KEY_DIR — смонтируйте его томом, иначе при пересоздании контейнера
# определения будут подписаны новым ключом, а клиенты его не знают.
ENV PACKPLACE_KEY_DIR=/data
VOLUME /data
COPY --from=build /out/packplace /packplace
EXPOSE 8080
ENTRYPOINT ["/packplace"]
CMD ["serve"]
