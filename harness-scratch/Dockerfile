# Sandbox: the agent (and therefore every bash command the model runs) lives here.
FROM python:3.12-slim
RUN pip install --no-cache-dir "anthropic>=2.9" "python-dotenv>=1.0"
COPY agent.py /app/agent.py
WORKDIR /work
ENTRYPOINT ["python", "/app/agent.py"]
