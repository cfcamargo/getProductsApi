FROM node:20-alpine

# Create app directory
WORKDIR /usr/src/app

# Install dependencies (prefer lockfile, fallback to install)
COPY package.json package-lock.json* ./
RUN npm ci --only=production 2>/dev/null || npm install --production

# Copy source
COPY . .

# Create non-root user and switch
RUN addgroup -S app && adduser -S app -G app || true
USER app

ENV NODE_ENV=production
EXPOSE 3000

CMD ["node", "src/server.js"]
