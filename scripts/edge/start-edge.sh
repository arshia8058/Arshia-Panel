#!/bin/sh
# Emulates the Altare HTTPS edge (Network → Domains → HTTPS name) in front of the panel port for the real tests:
# TLS termination with a certificate for NAME, HTTP/2 + HTTP/1.1 to clients (like Cloudflare), HTTP/1.1 to the origin, WebSocket upgrades, X-Forwarded-*,
# pooled keep-alive upstream connections (one origin connection carries many clients' requests), no buffering.
# usage: start-edge.sh <name> <listen port> <panel host:port> <work dir>      (DOCKER=1 → nginx:alpine on host network)
# EDGE_NO_PROTO=1: do not send X-Forwarded-Proto (an edge that only forwards Host / X-Forwarded-For / X-Forwarded-Host)
set -e
NAME=$1; LISTEN=$2; UP=$3; DIR=$4
PROTO_LINE='proxy_set_header X-Forwarded-Proto https;'
[ "$EDGE_NO_PROTO" = "1" ] && PROTO_LINE='# no X-Forwarded-Proto (EDGE_NO_PROTO=1)'
mkdir -p "$DIR/tmp"
cd "$DIR"
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj "/CN=Arshia test CA" -keyout ca.key -out ca.pem >/dev/null 2>&1
openssl req -newkey rsa:2048 -nodes -subj "/CN=$NAME" -keyout edge.key -out edge.csr >/dev/null 2>&1
printf "subjectAltName=DNS:%s\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n" "$NAME" > ext.cnf
openssl x509 -req -in edge.csr -CA ca.pem -CAkey ca.key -CAcreateserial -days 2 -extfile ext.cnf -out edge.pem >/dev/null 2>&1
cat > nginx.conf <<CONF
worker_processes 1;
pid $DIR/nginx.pid;
error_log $DIR/error.log warn;
events { worker_connections 1024; }
http {
  access_log off;
  client_body_temp_path $DIR/tmp; proxy_temp_path $DIR/tmp; fastcgi_temp_path $DIR/tmp; uwsgi_temp_path $DIR/tmp; scgi_temp_path $DIR/tmp;
  map \$http_upgrade \$connection_upgrade { default upgrade; '' ''; }
  upstream panel { server $UP; keepalive 16; }
  server {
    listen $LISTEN ssl http2;
    server_name $NAME;
    ssl_certificate $DIR/edge.pem;
    ssl_certificate_key $DIR/edge.key;
    client_max_body_size 0;
    location / {
      proxy_pass http://panel;
      proxy_http_version 1.1;
      proxy_set_header Host \$host;
      proxy_set_header Upgrade \$http_upgrade;
      proxy_set_header Connection \$connection_upgrade;
      proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
      $PROTO_LINE
      proxy_set_header X-Forwarded-Host \$host;
      proxy_buffering off;
      proxy_request_buffering off;
      proxy_read_timeout 1h;
      proxy_send_timeout 1h;
    }
  }
}
CONF
if [ "$DOCKER" = "1" ]; then
  docker run -d --name arshia-edge --network host -v "$DIR:$DIR" nginx:alpine nginx -c "$DIR/nginx.conf" -g 'daemon off;' >/dev/null
else
  nginx -c "$DIR/nginx.conf" -e "$DIR/error.log"
fi
sleep 1
echo "edge: https://$NAME (→ 127.0.0.1:$LISTEN) → http://$UP ; CA $DIR/ca.pem"
