// packplace — координатор рабочего места сборки FBS-заказов (ТЗ 2, 2.4).
//
// Один код, два варианта:
//
//	облачный:  PACKPLACE_DATABASE_URL=postgres://… packplace serve
//	локальный: PACKPLACE_LOCAL_TOKEN=… packplace serve --local --listen 127.0.0.1:7788
//
// Подкоманды: serve (по умолчанию), keygen, license-issue, version.
package main

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"packplace/internal/api"
	"packplace/internal/coord"
	"packplace/internal/market"
	"packplace/internal/secret"
	"packplace/internal/sign"
	"packplace/internal/store"
)

var version = "dev"

func main() {
	args := os.Args[1:]
	cmd := "serve"
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		cmd, args = args[0], args[1:]
	}
	var err error
	switch cmd {
	case "serve":
		err = serve(args)
	case "keygen":
		err = keygen(args)
	case "license-issue":
		err = licenseIssue(args)
	case "version":
		fmt.Println(version)
	default:
		err = fmt.Errorf("неизвестная команда %q (serve, keygen, license-issue, version)", cmd)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "packplace:", err)
		os.Exit(1)
	}
}

func env(name, def string) string {
	if v := os.Getenv(name); v != "" {
		return v
	}
	return def
}

func serve(args []string) error {
	fs := flag.NewFlagSet("serve", flag.ExitOnError)
	local := fs.Bool("local", os.Getenv("PACKPLACE_LOCAL") == "1", "локальный вариант: SQLite, только 127.0.0.1")
	listen := fs.String("listen", env("PACKPLACE_LISTEN", ""), "адрес (облако: :8080; локально: 127.0.0.1:порт)")
	token := fs.String("token", "", "токен Pier для локального варианта (лучше переменной PACKPLACE_LOCAL_TOKEN: аргументы видны в ps)")
	dbPath := fs.String("db", env("PACKPLACE_SQLITE_PATH", "packplace.db"), "файл SQLite")
	_ = fs.Parse(args)

	slog.SetDefault(slog.New(slog.NewTextHandler(os.Stderr, nil)))
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	dbURL := os.Getenv("PACKPLACE_DATABASE_URL")
	if *local && dbURL != "" {
		return errors.New("--local и PACKPLACE_DATABASE_URL несовместимы: локальный вариант работает на SQLite")
	}
	if !*local && dbURL == "" {
		return errors.New("задайте PACKPLACE_DATABASE_URL (облачный вариант) или --local (локальный, SQLite)")
	}
	demo := os.Getenv("PACKPLACE_DEMO") == "1"

	cfg := api.Config{BootstrapToken: os.Getenv("PACKPLACE_BOOTSTRAP_TOKEN"), PublicURL: os.Getenv("PACKPLACE_PUBLIC_URL"), Demo: demo}
	var st *store.SQLStore
	var err error
	keyDir := "."
	if *local {
		cfg.LocalToken = *token
		if cfg.LocalToken == "" {
			cfg.LocalToken = os.Getenv("PACKPLACE_LOCAL_TOKEN")
		}
		if len(cfg.LocalToken) < 16 {
			return errors.New("локальный вариант: нужен токен от Pier (PACKPLACE_LOCAL_TOKEN или --token), не короче 16 символов")
		}
		addr := *listen
		if addr == "" {
			addr = "127.0.0.1:7788"
		}
		if err := mustLoopback(addr); err != nil {
			return err
		}
		*listen = addr
		if err := os.MkdirAll(filepath.Dir(*dbPath), 0o700); err != nil {
			return err
		}
		keyDir = filepath.Dir(*dbPath)
		st, err = store.OpenSQLite(ctx, *dbPath)
	} else {
		if *listen == "" {
			*listen = ":8080"
		}
		keyDir = env("PACKPLACE_KEY_DIR", ".")
		st, err = store.OpenPostgres(ctx, dbURL, os.Getenv("PACKPLACE_MIGRATE_URL"), os.Getenv("PACKPLACE_APP_PASSWORD"))
	}
	if err != nil {
		return err
	}
	defer st.Close()

	cipher, err := loadCipher(keyDir, *local, demo)
	if err != nil {
		return err
	}
	wfKey, err := loadSigningKey(env("PACKPLACE_SIGNING_KEY_FILE", filepath.Join(keyDir, "workflow-key.pem")))
	if err != nil {
		return err
	}
	cfg.WorkflowKey = wfKey.Public()
	wfs, err := sign.SignedWorkflows(wfKey)
	if err != nil {
		return err
	}

	live := market.NewLive(st, cipher)
	live.GismtBase = os.Getenv("PACKPLACE_GISMT_BASE")
	live.GismtPG = env("PACKPLACE_GISMT_PG", "lp")
	if m, err := strconv.Atoi(env("PACKPLACE_GISMT_WARN_MINUTES", "60")); err == nil && m > 0 {
		live.WarnAhead = time.Duration(m) * time.Minute
	}
	prov := &market.Combined{Live: live}
	if demo {
		slog.Warn("PACKPLACE_DEMO=1: вместо ненастроенных площадок — выдуманные заказы и КИЗ; не для боевой работы")
		prov.Demo = market.NewDemoProviders(nil)
	}
	c := coord.New(st, prov, nil)
	for _, w := range wfs {
		c.Workflows = append(c.Workflows, coord.WorkflowRow{ID: w.ID, Version: w.Version, Definition: string(w.Definition), Signature: w.Signature})
	}
	if pk := os.Getenv("PACKPLACE_LICENSE_PUBKEY"); pk != "" {
		if c.Issuer, err = sign.ParsePublic(pk); err != nil {
			return err
		}
	}
	c.LicenseOff = os.Getenv("PACKPLACE_LICENSE") == "off" || demo
	if c.Issuer == nil && !c.LicenseOff {
		slog.Warn("PACKPLACE_LICENSE_PUBKEY не задан: лицензии не принимаются, активация мест вернёт license.missing (PACKPLACE_LICENSE=off отключает проверку)")
	}
	if err := c.SyncWorkflows(ctx); err != nil {
		return err
	}

	interval := 30 * time.Second
	if v, err := time.ParseDuration(os.Getenv("PACKPLACE_POLL_INTERVAL")); err == nil && v > 0 {
		interval = v
	}
	go (&api.Scheduler{C: c, Live: live, Interval: interval}).Run(ctx)

	srv := &http.Server{
		Addr:              *listen,
		Handler:           api.New(c, live, cfg).Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       2 * time.Minute,
		// WriteTimeout не задан: SSE живёт часами; обычные ответы короткие.
		IdleTimeout: 2 * time.Minute,
	}
	go func() {
		<-ctx.Done()
		shut, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = srv.Shutdown(shut)
	}()
	slog.Info("координатор запущен", "версия", version, "хранилище", st.Kind(), "адрес", *listen)
	if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}

// mustLoopback: локальный вариант слушает только loopback — токен Pier защищает
// от чужих процессов на этом ПК, но не от соседей по сети.
func mustLoopback(addr string) error {
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		return err
	}
	ip := net.ParseIP(host)
	if host == "localhost" {
		return nil
	}
	if ip == nil || !ip.IsLoopback() {
		return fmt.Errorf("локальный вариант слушает только 127.0.0.1 (получено %q)", addr)
	}
	return nil
}

// loadCipher: ключ сервера из PACKPLACE_SECRET_KEY. В локальном варианте при
// отсутствии ключа создаётся файл рядом с базой (0600): Pier хранит токены в
// хранилище ОС, но координатор — отдельный процесс и должен расшифровать их сам.
func loadCipher(dir string, local, demo bool) (*secret.Cipher, error) {
	if k := os.Getenv("PACKPLACE_SECRET_KEY"); k != "" {
		return secret.New(k)
	}
	if !local && !demo {
		return nil, errors.New("PACKPLACE_SECRET_KEY обязателен (openssl rand -base64 32): им шифруются токены площадок и ГИС МТ")
	}
	path := filepath.Join(dir, "secret.key")
	if raw, err := os.ReadFile(path); err == nil {
		return secret.New(strings.TrimSpace(string(raw)))
	}
	b := make([]byte, 32)
	_, _ = rand.Read(b)
	k := base64.StdEncoding.EncodeToString(b)
	if err := os.WriteFile(path, []byte(k+"\n"), 0o600); err != nil {
		return nil, err
	}
	slog.Warn("создан ключ шифрования токенов", "файл", path)
	return secret.New(k)
}

func loadSigningKey(path string) (*sign.Key, error) {
	if k, err := sign.Load(path); err == nil {
		return k, nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	k, err := sign.Generate()
	if err != nil {
		return nil, err
	}
	if err := k.Save(path); err != nil {
		return nil, fmt.Errorf("сохранить ключ подписи определений: %w", err)
	}
	slog.Warn("создан ключ подписи определений процессов", "файл", path, "открытый ключ", k.PublicB64())
	return k, nil
}

func keygen(args []string) error {
	if len(args) != 1 {
		return errors.New("использование: packplace keygen <файл.pem>")
	}
	if _, err := os.Stat(args[0]); err == nil {
		return fmt.Errorf("%s уже есть", args[0])
	}
	k, err := sign.Generate()
	if err != nil {
		return err
	}
	if err := k.Save(args[0]); err != nil {
		return err
	}
	fmt.Println(k.PublicB64())
	return nil
}

// licenseIssue — ключ издателя лицензий хранится у издателя, не на сервере.
func licenseIssue(args []string) error {
	fs := flag.NewFlagSet("license-issue", flag.ExitOnError)
	keyFile := fs.String("key", "", "закрытый ключ издателя (PEM)")
	org := fs.String("org", "", "идентификатор организации")
	seats := fs.Int("seats", 1, "число одновременно активных мест")
	until := fs.String("valid-until", "", "срок действия, RFC 3339 или YYYY-MM-DD")
	grace := fs.Int("grace-days", 0, "льготный период, дней")
	_ = fs.Parse(args)
	if *keyFile == "" || *org == "" || *until == "" {
		return errors.New("нужны --key, --org и --valid-until")
	}
	k, err := sign.Load(*keyFile)
	if err != nil {
		return err
	}
	t, err := time.Parse(time.RFC3339, *until)
	if err != nil {
		if t, err = time.Parse("2006-01-02", *until); err != nil {
			return err
		}
	}
	l, err := k.IssueLicense(sign.License{OrgID: *org, Seats: *seats, ValidUntil: t.UnixMilli(), GraceDays: *grace, IssuedAt: time.Now().UnixMilli()})
	if err != nil {
		return err
	}
	out, _ := jsonIndent(l)
	fmt.Println(out)
	return nil
}
