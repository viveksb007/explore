// widget-api: a tiny HTTP service with a readiness probe at /health.
//
// /health returns 200 {"status":"ok"} only when the required data file
// (<data_dir>/schema.sql) exists. Both the listen address and data_dir are read
// from /app/config.json at startup.
package main

import (
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
)

type config struct {
	Listen  string `json:"listen"`
	DataDir string `json:"data_dir"`
}

const (
	configPath   = "/app/config.json"
	requiredFile = "schema.sql"
)

func loadConfig() (config, error) {
	b, err := os.ReadFile(configPath)
	if err != nil {
		return config{}, err
	}
	var c config
	if err := json.Unmarshal(b, &c); err != nil {
		return config{}, err
	}
	return c, nil
}

func main() {
	cfg, err := loadConfig()
	if err != nil {
		log.Fatalf("level=fatal msg=\"cannot read config\" path=%s err=%v", configPath, err)
	}
	log.Printf("level=info msg=\"starting widget-api\" listen=%s data_dir=%s", cfg.Listen, cfg.DataDir)

	http.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
		dataFile := filepath.Join(cfg.DataDir, requiredFile)
		w.Header().Set("Content-Type", "application/json")
		if _, err := os.Stat(dataFile); err != nil {
			log.Printf("level=error msg=\"data file not found\" path=%s err=%v", dataFile, err)
			w.WriteHeader(http.StatusServiceUnavailable)
			fmt.Fprintf(w, `{"status":"unhealthy","detail":"required data file missing: %s"}`, dataFile)
			return
		}
		w.WriteHeader(http.StatusOK)
		fmt.Fprint(w, `{"status":"ok"}`)
	})

	log.Printf("level=info msg=\"listening\" addr=%s", cfg.Listen)
	if err := http.ListenAndServe(cfg.Listen, nil); err != nil {
		log.Fatalf("level=fatal msg=\"server failed\" err=%v", err)
	}
}
