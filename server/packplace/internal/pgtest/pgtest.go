// Package pgtest поднимает PostgreSQL для тестов. Порядок: переменная
// PACKPLACE_TEST_PG_URL (готовый сервер, суперпользователь) → docker
// (postgres:16) → локальные initdb/pg_ctl из PATH или Homebrew. Если ничего
// нет — Start возвращает причину, и тест честно пропускается.
package pgtest

import (
	"context"
	"database/sql"
	"fmt"
	"net"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	_ "github.com/jackc/pgx/v5/stdlib"
)

const AppPassword = "apppw-test"

type Server struct {
	adminURL string // суперпользователь, база postgres
	host     string
	stop     func()
	n        int
	mu       sync.Mutex
	Source   string
}

var (
	once    sync.Once
	server  *Server
	skipWhy string
)

// Start возвращает общий сервер либо причину, по которой его нет.
func Start() (*Server, string) {
	once.Do(func() { server, skipWhy = start() })
	return server, skipWhy
}

// Shutdown останавливает сервер; вызывать из TestMain.
func Shutdown() {
	if server != nil && server.stop != nil {
		server.stop()
	}
}

func start() (*Server, string) {
	if u := os.Getenv("PACKPLACE_TEST_PG_URL"); u != "" {
		pu, err := url.Parse(u)
		if err != nil {
			return nil, "PACKPLACE_TEST_PG_URL: " + err.Error()
		}
		return &Server{adminURL: u, host: pu.Host, Source: "PACKPLACE_TEST_PG_URL"}, ""
	}
	if s, why := startDocker(); s != nil {
		return s, ""
	} else if _, err := exec.LookPath("docker"); err == nil {
		skipWhy = why
	}
	s, why2 := startLocal()
	if s != nil {
		return s, ""
	}
	return nil, "PostgreSQL недоступен для тестов: docker не запущен или нет образа postgres:16, локальных initdb/pg_ctl тоже нет (" + why2 + "). Запустите Docker или задайте PACKPLACE_TEST_PG_URL"
}

func waitReady(adminURL string) error {
	var last error
	for i := 0; i < 120; i++ {
		db, err := sql.Open("pgx", adminURL)
		if err == nil {
			last = db.Ping()
			db.Close()
			if last == nil {
				return nil
			}
		} else {
			last = err
		}
		time.Sleep(500 * time.Millisecond)
	}
	return last
}

func startDocker() (*Server, string) {
	if _, err := exec.LookPath("docker"); err != nil {
		return nil, "docker не найден"
	}
	if err := exec.Command("docker", "info").Run(); err != nil {
		return nil, "docker не запущен"
	}
	out, err := exec.Command("docker", "run", "-d", "--rm", "-p", "127.0.0.1::5432", "-e", "POSTGRES_PASSWORD=pw", "postgres:16").Output()
	if err != nil {
		return nil, "docker run: " + err.Error()
	}
	id := strings.TrimSpace(string(out))
	stop := func() { _ = exec.Command("docker", "rm", "-f", id).Run() }
	portOut, err := exec.Command("docker", "port", id, "5432/tcp").Output()
	if err != nil {
		stop()
		return nil, "docker port: " + err.Error()
	}
	hostport := strings.Fields(strings.TrimSpace(string(portOut)))[0]
	if i := strings.LastIndex(hostport, ":"); i >= 0 {
		hostport = "127.0.0.1" + hostport[i:]
	}
	admin := "postgres://postgres:pw@" + hostport + "/postgres?sslmode=disable"
	if err := waitReady(admin); err != nil {
		stop()
		return nil, "postgres в docker не поднялся: " + err.Error()
	}
	return &Server{adminURL: admin, host: hostport, stop: stop, Source: "docker postgres:16"}, ""
}

func findBin(name string) string {
	if p, err := exec.LookPath(name); err == nil {
		return p
	}
	matches, _ := filepath.Glob("/opt/homebrew/opt/postgresql@*/bin/" + name)
	matches2, _ := filepath.Glob("/usr/lib/postgresql/*/bin/" + name)
	for _, m := range append(matches, matches2...) {
		return m
	}
	return ""
}

func startLocal() (*Server, string) {
	initdb, pgctl := findBin("initdb"), findBin("pg_ctl")
	if initdb == "" || pgctl == "" {
		return nil, "нет initdb/pg_ctl"
	}
	dir, err := os.MkdirTemp("", "pp-pg-")
	if err != nil {
		return nil, err.Error()
	}
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err.Error()
	}
	port := l.Addr().(*net.TCPAddr).Port
	l.Close()
	data := filepath.Join(dir, "data")
	if out, err := exec.Command(initdb, "-D", data, "-U", "postgres", "--auth=trust", "-E", "UTF8").CombinedOutput(); err != nil {
		os.RemoveAll(dir)
		return nil, "initdb: " + string(out)
	}
	opts := fmt.Sprintf("-p %d -c listen_addresses=127.0.0.1 -c unix_socket_directories='' -c fsync=off", port)
	if out, err := exec.Command(pgctl, "-D", data, "-o", opts, "-l", filepath.Join(dir, "log"), "-w", "start").CombinedOutput(); err != nil {
		os.RemoveAll(dir)
		return nil, "pg_ctl: " + string(out)
	}
	stop := func() {
		_ = exec.Command(pgctl, "-D", data, "-m", "immediate", "stop").Run()
		os.RemoveAll(dir)
	}
	host := fmt.Sprintf("127.0.0.1:%d", port)
	admin := "postgres://postgres@" + host + "/postgres?sslmode=disable"
	if err := waitReady(admin); err != nil {
		stop()
		return nil, err.Error()
	}
	return &Server{adminURL: admin, host: host, stop: stop, Source: "локальный " + filepath.Base(filepath.Dir(filepath.Dir(initdb)))}, ""
}

// NewDB создаёт пустую базу и возвращает адреса: владельца схемы (миграции) и
// роли приложения packplace_app.
func (s *Server) NewDB(ctx context.Context) (ownerURL, appURL string, err error) {
	s.mu.Lock()
	s.n++
	name := fmt.Sprintf("pp_test_%d_%d", os.Getpid(), s.n)
	s.mu.Unlock()
	db, err := sql.Open("pgx", s.adminURL)
	if err != nil {
		return "", "", err
	}
	defer db.Close()
	if _, err := db.ExecContext(ctx, "CREATE DATABASE "+name); err != nil {
		return "", "", err
	}
	pu, _ := url.Parse(s.adminURL)
	pu.Path = "/" + name
	owner := pu.String()
	au := *pu
	au.User = url.UserPassword("packplace_app", AppPassword)
	return owner, au.String(), nil
}
