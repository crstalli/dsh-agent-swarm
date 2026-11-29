#!/bin/bash
# DSH Agent Swarm Hub Server Startup Script

echo "🚀 Starting DSH Agent Swarm Hub Server..."
echo "=========================================="

# Set defaults if not provided
export DSH_COORD_HUB_PORT=${DSH_COORD_HUB_PORT:-4100}
export DSH_COORD_HUB_TOKEN=${DSH_COORD_HUB_TOKEN:-dev-token}

echo "📋 Configuration:"
echo "   Hub Port: $DSH_COORD_HUB_PORT"
echo "   Auth Token: $DSH_COORD_HUB_TOKEN"
echo "   Web UI: http://127.0.0.1:$DSH_COORD_HUB_PORT/ui"
echo ""

# Check if port is available
if lsof -i :$DSH_COORD_HUB_PORT > /dev/null 2>&1; then
    echo "⚠️  Port $DSH_COORD_HUB_PORT is already in use"
    echo "   Try a different port: DSH_COORD_HUB_PORT=4101 $0"
    exit 1
fi

# Create hub directory if it doesn't exist
mkdir -p .dsh-coord-hub

echo "✅ Starting hub server..."
echo ""

# Start the hub server
node coord-core/index.js

echo ""
echo "🛑 Hub server stopped"
