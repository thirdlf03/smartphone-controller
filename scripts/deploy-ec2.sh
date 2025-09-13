#!/usr/bin/env bash
set -euo pipefail

# Deploys this repo to a single Amazon Linux 2023 EC2 instance
# - Uploads a zip to S3 (private), presigns it, and lets UserData download it
# - Opens port 3000 (HTTP) and starts the Node WebSocket+static server
#
# Prereqs: awscli v2, zip, jq, and valid AWS credentials

REGION="${AWS_REGION:-us-east-1}"
STACK="smartphone-controller"
PORT=3000

command -v aws >/dev/null || { echo "aws CLI not found"; exit 1; }
command -v zip >/dev/null || { echo "zip not found"; exit 1; }

echo "Checking AWS identity…"
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
echo "  Account: ${ACCOUNT_ID}"
echo "  Region : ${REGION}"

TMPDIR=$(mktemp -d)
ZIP_PATH="$TMPDIR/app.zip"

echo "Zipping app → $ZIP_PATH"
zip -q -r "$ZIP_PATH" server.js index.html viewer.html README.md || {
  echo "Could not zip files. Run from repo root."; exit 1;
}

BUCKET="${STACK}-${ACCOUNT_ID}-${REGION}-$(date +%s)"
echo "Creating S3 bucket: $BUCKET"
if [ "$REGION" = "us-east-1" ]; then
  aws s3api create-bucket --bucket "$BUCKET" --region "$REGION" >/dev/null
else
  aws s3api create-bucket --bucket "$BUCKET" --region "$REGION" \
    --create-bucket-configuration LocationConstraint="$REGION" >/dev/null
fi

echo "Uploading app.zip"
aws s3 cp "$ZIP_PATH" "s3://$BUCKET/app.zip" --region "$REGION" >/dev/null

echo "Generating presigned URL (valid 6h)…"
PRESIGNED=$(aws s3 presign "s3://$BUCKET/app.zip" --region "$REGION" --expires-in 21600)

echo "Resolving latest AL2023 AMI…"
AMI=$(aws ssm get-parameter \
  --name /aws/service/ami-amazon-linux-latest/al2023-ami-kernel-6.1-x86_64 \
  --region "$REGION" --query 'Parameter.Value' --output text)

echo "Finding default VPC & subnet…"
VPC=$(aws ec2 describe-vpcs --region "$REGION" --filters Name=isDefault,Values=true \
  --query 'Vpcs[0].VpcId' --output text)
if [ "$VPC" = "None" ] || [ -z "$VPC" ]; then
  echo "No default VPC in $REGION. Please set one up or modify this script."; exit 1;
fi
SUBNET=$(aws ec2 describe-subnets --region "$REGION" \
  --filters Name=vpc-id,Values="$VPC" Name=default-for-az,Values=true \
  --query 'Subnets[0].SubnetId' --output text)
if [ "$SUBNET" = "None" ] || [ -z "$SUBNET" ]; then
  SUBNET=$(aws ec2 describe-subnets --region "$REGION" \
    --filters Name=vpc-id,Values="$VPC" \
    --query 'Subnets[?MapPublicIpOnLaunch==`true`].[SubnetId]' --output text | head -n1)
fi
if [ -z "$SUBNET" ]; then
  echo "Could not find a public subnet."; exit 1;
fi

echo "Creating security group…"
SG_NAME="${STACK}-sg-$(date +%s)"
SG=$(aws ec2 create-security-group --group-name "$SG_NAME" --description "${STACK} SG" \
  --vpc-id "$VPC" --region "$REGION" --query GroupId --output text)
aws ec2 authorize-security-group-ingress --group-id "$SG" --protocol tcp --port "$PORT" \
  --cidr 0.0.0.0/0 --region "$REGION" >/dev/null

echo "Creating user-data…"
USERDATA="$TMPDIR/userdata.sh"
cat > "$USERDATA" <<EOF
#!/bin/bash -eux
dnf -y update || true
dnf -y install nodejs unzip curl
mkdir -p /opt/app
cd /opt/app
curl -L "$PRESIGNED" -o app.zip
unzip -o app.zip
cat >/etc/systemd/system/tilt.service <<'UNIT'
[Unit]
Description=Tilt Controller Node Server
After=network.target

[Service]
WorkingDirectory=/opt/app
ExecStart=/usr/bin/node /opt/app/server.js
Environment=PORT=$PORT
Restart=always
User=root

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now tilt.service
EOF

echo "Launching EC2 instance…"
INSTANCE_ID=$(aws ec2 run-instances --region "$REGION" \
  --image-id "$AMI" --instance-type t3.micro \
  --network-interfaces AssociatePublicIpAddress=true,DeviceIndex=0,SubnetId="$SUBNET",Groups="$SG" \
  --user-data file://"$USERDATA" \
  --tag-specifications 'ResourceType=instance,Tags=[{Key=Name,Value=smartphone-controller}]' \
  --query 'Instances[0].InstanceId' --output text)

echo "Waiting for instance to be ready… ($INSTANCE_ID)"
aws ec2 wait instance-status-ok --instance-ids "$INSTANCE_ID" --region "$REGION"

PUBLIC_DNS=$(aws ec2 describe-instances --instance-ids "$INSTANCE_ID" --region "$REGION" \
  --query 'Reservations[0].Instances[0].PublicDnsName' --output text)

echo ""
echo "Deployed!"
echo "  Viewer     : http://$PUBLIC_DNS:$PORT/"
echo "  Controller : http://$PUBLIC_DNS:$PORT/controller"
echo ""
echo "Cleanup commands (when you are done):"
cat <<CLEAN
aws ec2 terminate-instances --instance-ids $INSTANCE_ID --region $REGION
aws ec2 wait instance-terminated --instance-ids $INSTANCE_ID --region $REGION
aws ec2 delete-security-group --group-id $SG --region $REGION
aws s3 rm s3://$BUCKET/app.zip --region $REGION
aws s3api delete-bucket --bucket $BUCKET --region $REGION
CLEAN

