# Imagen de la API RutaMaya (Node.js + Express + pg)
FROM node:20-alpine

WORKDIR /app
ENV NODE_ENV=production

# Instalar dependencias primero (aprovecha la caché de capas)
COPY package*.json ./
RUN npm install --omit=dev && npm cache clean --force

COPY src ./src

# Ejecutar como usuario sin privilegios
USER node
EXPOSE 3000
CMD ["node", "src/server.js"]
