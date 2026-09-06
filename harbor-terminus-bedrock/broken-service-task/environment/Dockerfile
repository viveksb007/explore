FROM golang:1.22

# curl for the verifier's health probe; procps for pkill in run.sh / test.sh;
# tmux + asciinema so the terminus-2 agent can drive the terminal without
# needing network at runtime (the container runs no-network).
RUN apt-get update \
    && apt-get install -y --no-install-recommends curl procps tmux asciinema \
    && rm -rf /var/lib/apt/lists/*

# Keep the build hermetic: no toolchain downloads, no module proxy at runtime.
ENV GOTOOLCHAIN=local
ENV GOPROXY=off

WORKDIR /app
COPY . /app
RUN chmod +x /app/run.sh && go build -o /app/widget-api .

# Start the (currently broken) service at boot and keep the container alive.
# The verifier restarts the service itself, so grading never depends on this.
CMD ["bash", "-c", "/app/run.sh & exec sleep infinity"]
