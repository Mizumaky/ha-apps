# Plain official Node image; this app needs nothing from the Home Assistant base image.
FROM node:22-alpine
WORKDIR /app
COPY app/package.json app/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY app/*.js app/*.mjs ./
ENV PORT=8099
CMD ["node", "server.js"]
