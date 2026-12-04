// Package testkit — общие помощники тестов: оба хранилища и их запуск.
package testkit

import (
	"context"
	"testing"

	"packplace/internal/pgtest"
	"packplace/internal/store"
)

type Backend struct {
	Name string
	Open func(t *testing.T, ctx context.Context) *store.SQLStore
}

// Backends — SQLite (всегда) и PostgreSQL (если нашёлся docker или локальный
// сервер; иначе тест пропускается с причиной).
func Backends() []Backend {
	return []Backend{
		{"sqlite", func(t *testing.T, ctx context.Context) *store.SQLStore {
			st, err := store.OpenSQLite(ctx, t.TempDir()+"/pp.db")
			if err != nil {
				t.Fatal(err)
			}
			return st
		}},
		{"postgres", func(t *testing.T, ctx context.Context) *store.SQLStore {
			srv, why := pgtest.Start()
			if srv == nil {
				t.Skip(why)
			}
			owner, app, err := srv.NewDB(ctx)
			if err != nil {
				t.Fatal(err)
			}
			st, err := store.OpenPostgres(ctx, app, owner, pgtest.AppPassword)
			if err != nil {
				t.Fatal(err)
			}
			return st
		}},
	}
}

// Owner открывает отдельное подключение владельца схемы к той же базе PostgreSQL
// (для проверки RLS из-под роли приложения нужны оба адреса).
