FROM python:3.12-slim
ENV PYTHONUNBUFFERED=1
WORKDIR /app
RUN pip install --no-cache-dir fastapi uvicorn cryptography
COPY app /app/app
EXPOSE 8000
CMD ["uvicorn", "app.payment_gateway:app", "--host", "0.0.0.0", "--port", "8000"]
