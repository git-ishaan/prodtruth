package gateway

import "net/http"

type Server struct{}

func (s *Server) ServeCharge(w http.ResponseWriter, r *http.Request) {
	w.WriteHeader(200)
}

func Ping() string {
	return "pong"
}
