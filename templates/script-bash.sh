#!/bin/bash -e

# Options from "args" in the set
EXT="$1"

echo "Runs $WHEN a $EVENT, in $EXEC_DIR"
echo "Seed $SEED, frame $FRAME, $WIDTH x $HEIGHT"

# Write to TEMP_DIR first, so a script that fails halfway leaves no half a file behind
cp "$EXEC_DIR/$SEED.png" "$TEMP_DIR/copy.$EXT"
mv -f "$TEMP_DIR/copy.$EXT" "$EXEC_DIR/$SEED-copy.$EXT"
