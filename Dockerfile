FROM node:22-alpine
WORKDIR /app
COPY server.js .
ENV NODE_OPTIONS=--dns-result-order=ipv4first
USER node
EXPOSE 7000
CMD ["node", "server.js"]
