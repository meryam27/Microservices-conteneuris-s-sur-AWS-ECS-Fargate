FROM node:24-bookworm-slim
WORKDIR /srv
COPY package*.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY server.js trace.js ./
USER node
EXPOSE 8080
CMD ["node","server.js"]
